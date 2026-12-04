// Public-only language cards: own public repos + verified contributor repos.
//
// Discover candidates from own non-fork repositories, yearly contribution groups
// and paginated authored PRs. Verify the account against the paginated REST
// contributors endpoint for every candidate; PR/issue/review alone never qualifies
// an external repository. Stable repository IDs deduplicate the candidate set.
//
// Language weights and breakdown commit counts come from that same contributors
// response. Yearly contribution groups still supply the stats card's existing
// contribution metrics.
//
// Weighting (commit-count proxy): GitHub exposes no per-author language bytes, so the
// card cannot show "bytes you personally wrote". Instead each repository's language
// bytes are weighted by the number of commits YOU made to that repo (from the
// contributors API). This is a proxy for "where you actually worked", not an exact
// per-author byte count. See https://docs.github.com/en/rest/repos/repos#list-repository-contributors
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import path from "node:path";

const token = process.env.GH_TOKEN;
const login = process.env.CARD_USER;
const out = process.env.CARD_OUT || "profile/top-langs.svg";
const unweightedOut = process.env.UNWEIGHTED_CARD_OUT || "profile/top-langs-unweighted.svg";
const statsOut = process.env.STATS_OUT || "profile/stats.svg";
const coreDir = process.env.CORE_DIR;
const langsCount = Number(process.env.LANGS_COUNT || 8);

if (!token || !login || !coreDir) {
  throw new Error("GH_TOKEN, CARD_USER and CORE_DIR are required");
}

const gql = async (query, variables) => {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Authorization: `bearer ${token}`,
      "Content-Type": "application/json",
      "User-Agent": "readme-cards",
    },
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json();
  if (json.errors) {
    throw new Error(json.errors.map((e) => e.message).join("; "));
  }
  return json.data;
};

// 1) own public repos (ownerAffiliations filters the viewed user, not the viewer)
const OWN_QUERY = `query ($login: String!, $first: Int!) {
  user(login: $login) {
    repositories(first: $first, ownerAffiliations: [OWNER], isFork: false) {
      nodes { id name nameWithOwner isPrivate stargazerCount languages(first: 10) { edges { size node { name color } } } }
    }
  }
}`;

// 2) contribution years + per-year repo groups discover additional candidates
//    and preserve the stats card's existing contribution metrics.
const YEARS_QUERY = `query ($login: String!) {
  user(login: $login) { contributionsCollection { contributionYears } }
}`;
const YEAR_QUERY = `query ($login: String!, $from: DateTime!, $to: DateTime!) {
  user(login: $login) {
    contributionsCollection(from: $from, to: $to) {
      commitContributionsByRepository(maxRepositories: 100) {
        repository { id name nameWithOwner isPrivate stargazerCount }
        contributions { totalCount }
      }
      issueContributionsByRepository(maxRepositories: 100) { repository { id name nameWithOwner isPrivate stargazerCount } }
      pullRequestContributionsByRepository(maxRepositories: 100) { repository { id name nameWithOwner isPrivate stargazerCount } }
      pullRequestReviewContributionsByRepository(maxRepositories: 100) { repository { id name nameWithOwner isPrivate stargazerCount } }
    }
  }
}`;

const repos = new Map(); // id -> { id, nameWithOwner, isPrivate, languages }
const addRepo = (node, languages = []) => {
  if (!node || !node.id) return;
  if (!repos.has(node.id)) {
    repos.set(node.id, {
      id: node.id,
      name: node.name,
      nameWithOwner: node.nameWithOwner,
      isPrivate: node.isPrivate,
      stars: node.stargazerCount ?? 0,
      languages,
    });
  }
};

// own public repos (with language bytes already inlined)
const ownIds = new Set();
const own = await gql(OWN_QUERY, { login, first: 100 });
for (const node of own.user.repositories.nodes) {
  if (node) {
    addRepo(node, node.languages?.edges ?? []);
    if (node.id) ownIds.add(node.id);
  }
}

// Authored PRs, across all states and pages, provide candidates even when the
// yearly contribution groups did not list them. Contributor status is checked below.
const PR_QUERY = `query ($login: String!, $after: String) {
  user(login: $login) {
    pullRequests(first: 100, after: $after, states: [OPEN, CLOSED, MERGED]) {
      nodes { repository { id name nameWithOwner isPrivate stargazerCount owner { login } } state }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;
// Stats card counts PRs only in repositories the account does NOT own:
// user.pullRequests.totalCount mixes in PRs authored inside one's own
// (often forked) repositories, which is not external contribution.
let externalPRs = 0;
let externalPRsMerged = 0;
let prCursor = null;
do {
  const connection = (await gql(PR_QUERY, { login, after: prCursor })).user.pullRequests;
  for (const pr of connection.nodes) {
    const repo = pr?.repository;
    if (!repo?.id || repo.isPrivate) continue;
    addRepo(repo);
    if (repo.owner?.login?.toLowerCase() === login.toLowerCase()) continue;
    externalPRs += 1;
    if (pr.state === "MERGED") externalPRsMerged += 1;
  }
  if (!connection.pageInfo.hasNextPage) break;
  const nextCursor = connection.pageInfo.endCursor;
  if (!nextCursor || nextCursor === prCursor) {
    throw new Error("authored PR pagination did not advance");
  }
  prCursor = nextCursor;
} while (true);

// Contribution history for commit weights and the stats card's discovery.
const { contributionYears } = (await gql(YEARS_QUERY, { login })).user
  .contributionsCollection;
const langCache = new Map(); // id -> edges
const fetchLanguages = async (id) => {
  if (langCache.has(id)) return langCache.get(id);
  const q = `query ($id: ID!) {
    node(id: $id) {
      ... on Repository { languages(first: 10) { edges { size node { name color } } } }
    }
  }`;
  const data = await gql(q, { id });
  const edges = data.node?.languages?.edges ?? [];
  langCache.set(id, edges);
  return edges;
};

// Preserve the stats card's contribution-based repository metric.
const contributedIds = new Set(); // repos reached through contribution records
let scannedYears = 0;
for (const year of contributionYears) {
  const from = `${year}-01-01T00:00:00Z`;
  const to = `${year}-12-31T23:59:59Z`;
  const col = (
    await gql(YEAR_QUERY, { login, from, to })
  ).user.contributionsCollection;
  for (const item of col.commitContributionsByRepository) {
    addRepo(item.repository);
    if (item.repository?.id) contributedIds.add(item.repository.id);
  }
  for (const key of [
    "issueContributionsByRepository",
    "pullRequestContributionsByRepository",
    "pullRequestReviewContributionsByRepository",
  ]) {
    for (const item of col[key]) {
      addRepo(item.repository);
      if (item.repository?.id) contributedIds.add(item.repository.id);
    }
  }
  scannedYears += 1;
}

// Read all contributor pages, not just the top 100 shown in the Insights graph.
// An unavailable/error response must fail the run, never erase a repo as "not a contributor".
const contributorCommits = async (repo) => {
  const repoPath = repo.nameWithOwner.split("/").map(encodeURIComponent).join("/");
  for (let page = 1; ; page += 1) {
    const res = await fetch(
      `https://api.github.com/repos/${repoPath}/contributors?per_page=100&page=${page}`,
      { headers: {
        Authorization: `bearer ${token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "readme-cards",
      } },
    );
    if (res.status === 204) return 0; // Empty repository.
    if (!res.ok) {
      throw new Error(`contributors for ${repo.nameWithOwner}: HTTP ${res.status}`);
    }
    const contributors = await res.json();
    if (!Array.isArray(contributors)) {
      throw new Error(`invalid contributors response for ${repo.nameWithOwner}`);
    }
    const author = contributors.find((entry) => entry.login?.toLowerCase() === login.toLowerCase());
    if (author) {
      if (!Number.isInteger(author.contributions) || author.contributions < 1) {
        throw new Error(`invalid contributor commit count for ${repo.nameWithOwner}`);
      }
      return author.contributions;
    }
    if (!/rel="next"/.test(res.headers.get("link") || "")) return 0;
  }
};

// Verify inclusion and use the same contributor commit count for weights and details.
let publicRepos = 0;
let bytesRaw = 0;
const languages = {};
const unweightedLanguages = {};
const repoDetails = [];
for (const repo of repos.values()) {
  if (repo.isPrivate) continue;
  const commits = await contributorCommits(repo);
  if (!ownIds.has(repo.id) && commits === 0) continue;
  const weight = commits || 1; // Retain own public repositories with no attributed commits.
  const edges = repo.languages?.length ? repo.languages : await fetchLanguages(repo.id);
  publicRepos += 1;
  const repoLanguages = edges.filter((edge) => edge?.node);
  const rawBytes = repoLanguages.reduce((sum, edge) => sum + edge.size, 0);
  repoDetails.push({
    name: repo.nameWithOwner,
    commits,
    weight,
    rawBytes,
    weightedBytes: rawBytes * weight,
    languages: repoLanguages,
  });
  for (const edge of edges) {
    if (!edge || !edge.node) continue;
    const key = edge.node.name;
    // Both cards use the same repositories and fetched language bytes.
    for (const [target, size] of [
      [languages, edge.size * weight],
      [unweightedLanguages, edge.size],
    ]) {
      const current = target[key];
      if (current) {
        current.size += size;
        current.count += 1;
      } else {
        target[key] = {
          name: key,
          color: edge.node.color || "#555555",
          size,
          count: 1,
        };
      }
    }
    bytesRaw += edge.size;
  }
}
if (bytesRaw === 0) {
  throw new Error("no language bytes fetched; refusing to overwrite the card");
}

// upstream default formatting: size^1 * count^0 (count is repo count, exponent 0)
// --- keep the README note in sync with the number computed above -------------------
// Reuses publicRepos (already counted for the card). No second discovery pass.
const weightedTotal = repoDetails.reduce((sum, repo) => sum + repo.weightedBytes, 0);
const commitTotal = repoDetails.reduce((sum, repo) => sum + repo.commits, 0);
const percent = (part, total) => total ? `${(part / total * 100).toFixed(2)}%` : "0.00%";
const integer = (value) => value.toLocaleString("en-US");
const cell = (value) => String(value).replace(/\|/g, "&#124;").replace(/[\r\n]/g, " ");
const detailRows = repoDetails
  .sort((a, b) => b.weightedBytes - a.weightedBytes || a.name.localeCompare(b.name))
  .map((repo) => {
    const mainLanguages = [...repo.languages]
      .sort((a, b) => b.size - a.size)
      .slice(0, 3)
      .map((edge) => `${cell(edge.node.name)} ${percent(edge.size, repo.rawBytes)}`)
      .join(", ") || "—";
    return `| [${cell(repo.name)}](https://github.com/${repo.name}) | ${integer(repo.commits)} | ${integer(repo.weight)} | ${integer(repo.rawBytes)} | ${percent(repo.rawBytes, bytesRaw)} | ${percent(repo.weightedBytes, weightedTotal)} | ${mainLanguages} |`;
  });
const detailsBlock = [
  "<!-- lang-repo-details:start -->",
  "<details>",
  `<summary>Repository details (${publicRepos} public repos · ${integer(commitTotal)} commits)</summary>`,
  "",
  "Sorted by weighted share. All numbers come from the same scan as the cards above.",
  "",
  "| Repository | My commits | Weight | Language bytes | Unweighted share | Weighted share | Top 3 languages |",
  "| :--- | ---: | ---: | ---: | ---: | ---: | :--- |",
  ...detailRows,
  `| **Total** | **${integer(commitTotal)}** | — | **${integer(bytesRaw)}** | **100.00%** | **100.00%** | — |`,
  "",
  "- Scope: my public non-fork repos, plus public repos where the GitHub Contributors API confirms I'm a contributor; PRs, issues or reviews alone don't qualify an external repo.",
  "- Commit counts and weights come from the [GitHub Contributors API](https://docs.github.com/en/rest/repos/repos#list-repository-contributors); own repos where it finds no record show 0 commits and get weight 1.",
  "- Candidate repos come from my own repos, yearly public contributions and my authored PRs, then get verified page by page against the contributors endpoint. The API may cache for hours; anonymous commits with no linked account can't be attributed.",
  "- Unweighted share = repo language bytes ÷ total language bytes; weighted share = repo language bytes × weight ÷ total weighted bytes.",
  "- Language bytes are GitHub's per-repo language data (top 10 languages per repo), not bytes I personally wrote; the top-language percentages use that repo's collected bytes as the denominator.",
  "- The table lists all collected languages; each card shows only its top 20 and renormalizes, so per-repo shares here and per-language shares on the cards differ by design. Rounded percentages may not sum to exactly 100%.",
  "",
  "</details>",
  "<!-- lang-repo-details:end -->",
].join("\n");
const README_PATH = process.env.README_PATH || "README.md";
const noteLine = `Both cards cover the same ${publicRepos} public repos (my public non-fork repos + public repos where I'm a contributor); the left one is weighted by commit counts, the right one sums raw language bytes.`;
try {
  if (existsSync(README_PATH)) {
    const md = readFileSync(README_PATH, "utf8");
    const withNote = md.replace(/^(?:按你 commit 数加权 · |同一批 \d+ 个公开库|Both cards cover the same \d+ public repos).*$/m, noteLine);
    const detailsPattern = /<!-- lang-repo-details:start -->[\s\S]*?<!-- lang-repo-details:end -->/;
    const updated = detailsPattern.test(withNote)
      ? withNote.replace(detailsPattern, () => detailsBlock)
      : withNote.replace(noteLine, () => `${noteLine}\n\n${detailsBlock}`);
    if (updated !== md) {
      writeFileSync(README_PATH, updated);
      console.log(`updated ${README_PATH}: ${noteLine}`);
    } else {
      console.log(`${README_PATH}: note and repository details already current`);
    }
  }
} catch (err) {
  console.log(`::warning::could not update README note: ${err.message}`);
}
const sorted = Object.fromEntries(
  Object.entries(languages).sort(([, a], [, b]) => b.size - a.size),
);

const toUrl = (p) => pathToFileURL(path.join(coreDir, p)).href;
const { renderTopLanguages } = await import(toUrl("build/cards/top-languages.js"));
const { pickColorParams } = await import(toUrl("build/common/color.js"));
// --- stats card from the SAME scan -------------------------------------------------
// No second discovery pass: the repo set above already knows which repos are public,
// how many stars they carry, and which ones the account contributed to across years.
const publicList = [...repos.values()].filter((r) => !r.isPrivate);
// "Total Stars Earned" counts stars on repositories the account OWNS, not on every
// repo it merely contributed to - otherwise a big third-party project would inflate it.
const ownPublic = publicList.filter((r) => ownIds.has(r.id));
const totalStars = ownPublic.reduce((sum, r) => sum + (r.stars ?? 0), 0);

const USER_STATS_QUERY = `query ($login: String!) {
  user(login: $login) {
    name
    login
    followers { totalCount }
    pullRequests(first: 1) { totalCount }
    mergedPullRequests: pullRequests(states: MERGED) { totalCount }
    openIssues: issues(states: OPEN) { totalCount }
    closedIssues: issues(states: CLOSED) { totalCount }
    reviews: contributionsCollection { totalPullRequestReviewContributions }
    repositoryDiscussions { totalCount }
    repositoryDiscussionComments(onlyAnswers: true) { totalCount }
    repositoriesContributedTo(first: 1, contributionTypes: [COMMIT, ISSUE, PULL_REQUEST, REPOSITORY]) { totalCount }
  }
}`;
const su = (await gql(USER_STATS_QUERY, { login })).user;

const searchCommitCount = async (user) => {
  const res = await fetch(
    "https://api.github.com/search/commits?per_page=1&q=" + encodeURIComponent(`author:${user}`),
    {
      headers: {
        Authorization: `bearer ${token}`,
        Accept: "application/vnd.github.cloak-preview",
        "User-Agent": "readme-cards",
      },
    },
  );
  const json = await res.json();
  if (typeof json.total_count !== "number") {
    throw new Error("commit search failed: " + JSON.stringify(json).slice(0, 200));
  }
  return json.total_count;
};

const totalCommits = await searchCommitCount(login);
// PRs counted only in repositories owned by other accounts: PRs inside one's
// own (incl. forked) repositories are not external contribution.
const totalPRs = externalPRs;
const totalPRsMerged = externalPRsMerged;
const totalIssues = su.openIssues.totalCount + su.closedIssues.totalCount;
const totalReviews = su.reviews.totalPullRequestReviewContributions;
const { calculateRank } = await import(toUrl("build/calculateRank.js"));
const { renderStatsCard } = await import(toUrl("build/cards/stats.js"));

const statsData = {
  name: su.name || su.login,
  totalStars,
  totalCommits,
  totalPRs,
  totalPRsMerged,
  mergedPRsPercentage: totalPRs ? (totalPRsMerged / totalPRs) * 100 : 0,
  totalReviews,
  totalIssues,
  totalDiscussionsStarted: su.repositoryDiscussions?.totalCount ?? 0,
  totalDiscussionsAnswered: su.repositoryDiscussionComments?.totalCount ?? 0,
  contributedTo: su.repositoriesContributedTo.totalCount,
  // own repos excluded, matching upstream's default (contribs_include_own_repos = false)
  allTimeContributedTo: [...contributedIds].filter((id) => !ownIds.has(id)).length,
  rank: calculateRank({
    all_commits: true,
    commits: totalCommits,
    prs: totalPRs,
    reviews: totalReviews,
    issues: totalIssues,
    repos: ownPublic.length,
    stars: totalStars,
    followers: su.followers.totalCount,
  }),
};

const svg = renderTopLanguages(sorted, {
  ...pickColorParams({ theme: "buefy" }),
  layout: "compact",
  langs_count: langsCount,
  hide_title: false,
});

writeFileSync(out, svg);

const unweightedSorted = Object.fromEntries(
  Object.entries(unweightedLanguages).sort(([, a], [, b]) => b.size - a.size),
);
const unweightedSvg = renderTopLanguages(unweightedSorted, {
  ...pickColorParams({ theme: "buefy" }),
  layout: "compact",
  langs_count: langsCount,
  hide_title: false,
});
writeFileSync(unweightedOut, unweightedSvg);
console.log(
  `wrote ${unweightedOut}: ${Object.keys(unweightedSorted).length} languages from ` +
    `${publicRepos} public repos (${bytesRaw} raw bytes, unweighted)`,
);

// Relabel PR rows to "External PRs": this card counts only PRs in
// repositories owned by other accounts (see externalPRs above).
// Relabel the two Contributed rows: "(last year)" comes from
// repositoriesContributedTo (a full-history field, no time window) and holds
// only repos the account does not own; "(all time)" comes from the yearly
// contribution scan and adds the account's own forks. The time-based wording
// is misleading, so state the real difference: external vs incl. own forks.
// Post-process the rendered SVG because the core renderer has no per-item label override.
const relabelStats = (svg) => svg
  .replace(/>Total PRs Merged:<\/text>/g, ">External PRs Merged:</text>")
  .replace(/>Merged PRs Percentage:<\/text>/g, ">External Merged %</text>")
  .replace(/>Total PRs:<\/text>/g, ">External PRs:</text>")
  .replace(/>Contributed to \(last year\):<\/text>/g, ">Contributed (external):</text>")
  .replace(/>Contributed to \(all time\):<\/text>/g, ">Contributed (+ your forks):</text>");
const statsSvg = relabelStats(renderStatsCard(
  statsData,
  {
    ...pickColorParams({ theme: "buefy" }),
    show_icons: true,
    include_all_commits: true,
    // Match the width of the GitHub Roast card directly below in README.md
    // (rendered at width=440). Without this the stats card sizes to its longest
    // label (~467) and the two cards' left/right edges don't line up.
    card_width: 440,
    show: [
      "reviews",
      "discussions_started",
      "discussions_answered",
      "prs_merged",
      "prs_merged_percentage",
      "all_time_contribs",
    ],
  },
  login,
));
writeFileSync(statsOut, statsSvg);
console.log(
  `wrote ${statsOut}: stars=${totalStars} commits=${totalCommits} prs=${totalPRs} ` +
    `merged=${totalPRsMerged} issues=${totalIssues} contributedTo=${statsData.contributedTo}/${statsData.allTimeContributedTo}`,
);
console.log(
  `wrote ${out}: ${Object.keys(sorted).length} languages from ${publicRepos} public repos ` +
    `(${bytesRaw} raw bytes, commit-weighted); scanned ${scannedYears}/${contributionYears.length} contribution years`,
);