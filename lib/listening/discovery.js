const crypto = require("node:crypto");
const AlbumCatalog = require("../../models/AlbumCatalog");
const { createListeningMusicBrainz } = require("./musicBrainz");
const { normalize, catalogRevisionOf } = require("./common");
const SAFE_SUFFIX = /(?:\s*[-–—:]\s*)?(?:\((?:deluxe(?: edition| version)?|expanded(?: edition)?|bonus(?: track)?(?: edition| version)?|\d{1,3}(?:st|nd|rd|th) anniversary(?: edition)?)\)|(?:deluxe|expanded|bonus track|\d{1,3}(?:st|nd|rd|th) anniversary) edition)$/iu;
const LOCAL_QUERY_LIMIT = 20;
const SEARCH_LIMIT = 5;
const MERGE_LIMIT = 100;
const CANDIDATE_LIMIT = 5;
const DISTINCT_WORK = /\b(?:live|remix(?:ed)?|acoustic|instrumental|re-recorded|rerecorded|taylor(?:'s|’s) version)\b/iu;
function escapeRegex(value) { return String(value).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"); }
function simplifiedTitle(value) {
  const title = String(value || "").normalize("NFC").replace(/\s+/gu, " ").trim();
  const match = SAFE_SUFFIX.exec(title);
  if (!match || DISTINCT_WORK.test(match[0])) return "";
  const simplified = title.slice(0, match.index).replace(/[\s:–—-]+$/gu, "").trim();
  return simplified && normalize(simplified) !== normalize(title) ? simplified : "";
}
function candidate(row, evidence) { return { albumId: row.albumId, title: row.title, artistDisplayName: row.artistDisplayName, catalogRevision: catalogRevisionOf(row), evidence }; }
function trackEvidence(providerTracks, catalogTracks) {
  const provider = providerTracks.map(normalize).filter(Boolean);
  const catalog = catalogTracks.map((row) => normalize(row.title)).filter(Boolean);
  const duplicates = (items) => [...new Set(items.filter((item, index) => items.indexOf(item) !== index))];
  const duplicateTitles = [...new Set([...duplicates(provider), ...duplicates(catalog)])];
  const p = new Set(provider); const c = new Set(catalog);
  const sharedTracks = [...p].filter((title) => c.has(title) && !duplicateTitles.includes(title));
  return { source: "lastfm_album_info", sharedTracks, sharedTrackCount: sharedTracks.length, missingTracks: [...c].filter((title) => !p.has(title)), extraTracks: [...p].filter((title) => !c.has(title)), duplicateTitles, providerTrackCount: provider.length, catalogTrackCount: catalog.length, countDifference: provider.length - catalog.length };
}
function stableEvidenceHash(value) {
  const stable = JSON.stringify(value, (key, field) => ["retrievedAt", "refreshedAt", "providerMetadataError"].includes(key) ? undefined : field);
  return crypto.createHash("sha256").update(stable).digest("hex");
}
function artistMatches(row, artist) {
  // Recent-track artists do not establish album-artist identity from guest credits.
  return normalize(row.artistDisplayName || row.artist) === normalize(artist);
}
function mergeCandidates(groups, limit = 5) {
  const byId = new Map();
  for (const group of groups) for (const item of group) {
    const current = byId.get(item.albumId);
    if (current) current.evidence.push(...item.evidence);
    else byId.set(item.albumId, { ...item, evidence: [...item.evidence] });
  }
  const rank = (item) => item.evidence.some((entry) => entry.type === "verified_release_group") ? 3 : item.evidence.some((entry) => entry.type === "exact_local") ? 2 : 1;
  const overlap = (item) => Math.max(0, ...item.evidence.filter((entry) => !entry.identifierConflicts?.length).map((entry) => entry.sharedTrackCount || 0));
  return [...byId.values()].sort((a, b) => rank(b) - rank(a) || overlap(b) - overlap(a) || a.title.localeCompare(b.title) || a.albumId.localeCompare(b.albumId)).slice(0, limit);
}
function createDiscoveryService(options = {}) {
  const Catalog = options.AlbumCatalog || AlbumCatalog;
  const provider = options.provider;
  const musicBrainz = options.musicBrainz || createListeningMusicBrainz(options.musicBrainzOptions || {});
  const clock = options.clock || (() => new Date());
  const hasCustomBaseline = typeof options.baselineForAlbum === "function";
  const getBaseline = options.baselineForAlbum || ((album) => require("../baselines/service").baselineForAlbum(album));
  const getBaselines = options.baselinesForAlbums || ((albums) => require("../baselines/service").baselinesForAlbums(albums));
  const fields = "albumId title artistDisplayName catalogRevision tracks externalReferences";
  async function localByTitle(artist, title, type, titleOnly = false, limits = null, loadedCatalog = null) {
    const rows = await Catalog.find({ title: new RegExp(`^${escapeRegex(title)}$`, "iu"), ...(titleOnly ? {} : { artistDisplayName: new RegExp(`^${escapeRegex(artist)}$`, "iu") }) }).select(fields).sort({ albumId: 1 }).limit(LOCAL_QUERY_LIMIT).lean();
    if (limits && rows.length >= LOCAL_QUERY_LIMIT) limits.reached = true;
    const matched = rows.filter((row) => normalize(row.title) === normalize(title) && (titleOnly || artistMatches(row, artist)));
    if (loadedCatalog) for (const row of matched) loadedCatalog.set(row.albumId, row);
    return matched.map((row) => candidate(row, [{ type, artist, album: title }]));
  }
  async function localReferences(ids, artist, evidence, limits = null, loadedCatalog = null) {
    if (!ids.length) return [];
    const rows = await Catalog.find({ externalReferences: { $elemMatch: { provider: "musicbrainz", entityType: "release-group", externalId: { $in: ids } } } }).select(fields).sort({ albumId: 1 }).limit(LOCAL_QUERY_LIMIT).lean();
    if (limits && rows.length >= LOCAL_QUERY_LIMIT) limits.reached = true;
    if (loadedCatalog) for (const row of rows) loadedCatalog.set(row.albumId, row);
    return rows.map((row) => candidate(row, evidence));
  }
  // Batch all valid MusicBrainz search MBIDs into one catalog lookup instead of one query per hit.
  async function localSearchReferences(validRows, retrievedAt, limits = null, loadedCatalog = null) {
    if (!validRows.length) return [];
    const uniqueIds = [...new Set(validRows.map((row) => row.externalId))];
    const batchLimit = LOCAL_QUERY_LIMIT * uniqueIds.length;
    const rows = await Catalog.find({
      externalReferences: { $elemMatch: { provider: "musicbrainz", entityType: "release-group", externalId: { $in: uniqueIds } } },
    }).select(fields).sort({ albumId: 1 }).limit(batchLimit).lean();
    if (limits && rows.length >= batchLimit) limits.reached = true;
    const byExternalId = new Map();
    for (const row of rows) {
      if (loadedCatalog) loadedCatalog.set(row.albumId, row);
      for (const ref of row.externalReferences || []) {
        if (ref.provider === "musicbrainz" && ref.entityType === "release-group" && ref.externalId) {
          const list = byExternalId.get(ref.externalId) || [];
          if (!list.includes(row)) list.push(row);
          byExternalId.set(ref.externalId, list);
        }
      }
    }
    const searched = [];
    for (const row of validRows) {
      const matched = (byExternalId.get(row.externalId) || []).slice(0, LOCAL_QUERY_LIMIT);
      if (limits && matched.length >= LOCAL_QUERY_LIMIT) limits.reached = true;
      const evidence = [{
        type: "musicbrainz_search_candidate",
        releaseGroupMbid: row.externalId,
        sourceUrl: `https://musicbrainz.org/release-group/${row.externalId}`,
        retrievedAt,
      }];
      for (const catalogRow of matched) searched.push(candidate(catalogRow, evidence));
    }
    return searched;
  }
  async function discover({ artist, album }) {
    const retrievedAt = clock().toISOString();
    // Every query and merge is capped. Record when a cap may have hidden candidates, separately from
    // provider failures: the worker treats `incomplete` as a reason to keep the previous snapshot.
    const limits = { reached: false };
    const loadedCatalog = new Map();
    const exact = await localByTitle(artist, album, "exact_local", false, limits, loadedCatalog);
    const simplified = simplifiedTitle(album);
    const simplifiedMatches = simplified ? await localByTitle(artist, simplified, "simplified_edition_label", false, limits, loadedCatalog) : [];
    const errors = []; let albumMetadata = null; let relationship = null; let searched = []; let verified = []; let providerSearch = [];
    if (provider) {
      try { albumMetadata = await provider.albumInfo({ artist, album }); }
      catch { errors.push("lastfm_album_info_unavailable"); }
    }
    if (albumMetadata?.mbid && musicBrainz.releaseRelationship) {
      try {
        relationship = await musicBrainz.releaseRelationship(albumMetadata.mbid);
        if (relationship) verified = await localReferences([relationship.releaseGroupMbid], artist, [{ type: "verified_release_group", ...relationship }], limits, loadedCatalog);
      } catch { errors.push("musicbrainz_release_lookup_unavailable"); }
    }
    try {
      const remote = await musicBrainz.searchReleaseGroups(`${artist} ${simplified || album}`, SEARCH_LIMIT);
      const valid = remote.filter((row) => artistMatches(row, artist) && [normalize(album), normalize(simplified)].includes(normalize(row.title)));
      // Relevance within a bounded page cannot establish whether unseen hits are relevant.
      if (remote.length >= SEARCH_LIMIT) limits.reached = true;
      providerSearch = valid.map(({ externalId, title, artistDisplayName }) => ({ externalId, title, artistDisplayName })).sort((a, b) => a.externalId.localeCompare(b.externalId));
      searched = await localSearchReferences(valid, retrievedAt, limits, loadedCatalog);
    } catch { errors.push("musicbrainz_search_unavailable"); }
    const titleMatches = await localByTitle(artist, album, "title_only", true, limits, loadedCatalog);
    const alternateTitleMatches = simplified ? await localByTitle(artist, simplified, "title_only_simplified", true, limits, loadedCatalog) : [];
    let candidates = mergeCandidates([exact, verified, simplifiedMatches, searched, titleMatches, alternateTitleMatches], MERGE_LIMIT);
    if (candidates.length >= MERGE_LIMIT) limits.reached = true;
    const candidatesFound = candidates.length;
    const missingCatalogIds = candidates.map((item) => item.albumId).filter((albumId) => !loadedCatalog.has(albumId));
    if (missingCatalogIds.length) {
      const catalog = await Catalog.find({ albumId: { $in: missingCatalogIds } }).select(fields).lean();
      for (const row of catalog) loadedCatalog.set(row.albumId, row);
    }
    const candidateRows = candidates.map((item) => loadedCatalog.get(item.albumId)).filter(Boolean);
    const baselinesByAlbumId = !hasCustomBaseline && candidateRows.length ? await getBaselines(candidateRows) : null;
    for (const item of candidates) {
      const row = loadedCatalog.get(item.albumId);
      const baseline = hasCustomBaseline ? await getBaseline(row) : (baselinesByAlbumId?.get(item.albumId) || null);
      const conflicts = [];
      if (albumMetadata && !artistMatches(albumMetadata, artist)) conflicts.push("Last.fm album artist differs from the recent-track artist");
      if (relationship && !(row?.externalReferences || []).some((ref) => ref.provider === "musicbrainz" && ref.entityType === "release-group" && ref.externalId === relationship.releaseGroupMbid)) conflicts.push("Verified release group differs from catalog references");
      item.evidence.push({ sourceUrl: albumMetadata?.url || "", retrievedAt: albumMetadata?.retrievedAt || retrievedAt, identifierConflicts: conflicts, comparisonBasis: baseline ? "reviewed_standard_baseline" : "unreviewed_catalog_tracks", baselineId: baseline?.baselineId || "", baselineHash: baseline?.tracklistHash || "", artistCreditDifference: !artistMatches(row, artist), ...(albumMetadata ? trackEvidence(albumMetadata.tracks || [], baseline?.tracks || row?.tracks || []) : {}), source: "candidate_comparison", duplicateTitleAmbiguity: candidates.filter((other) => normalize(other.title) === normalize(item.title)).length > 1 });
    }
    candidates = mergeCandidates([candidates], CANDIDATE_LIMIT);
    const evidence = [{ source: "candidate_discovery", retrievedAt, simplifiedTitle: simplified, providerMetadataAvailable: Boolean(albumMetadata), providerMetadataError: errors.join(","), sourceUrl: albumMetadata?.url || "", duplicateTitleAmbiguity: candidates.length > 1, candidatesFound, candidatesShown: candidates.length, candidateLimitReached: limits.reached || candidatesFound > candidates.length, candidateQueryLimitReached: limits.reached }];
    return { candidates, evidence, incomplete: errors.length > 0, evidenceHash: stableEvidenceHash({ albumMetadata, relationship, providerSearch, baselines: candidates.map((item) => ({ albumId: item.albumId, catalogRevision: item.catalogRevision, baselines: item.evidence.filter((entry) => entry.baselineId).map(({ baselineId, baselineHash }) => ({ baselineId, baselineHash })) })) }) };
  }
  return { discover };
}
module.exports = { createDiscoveryService, simplifiedTitle, trackEvidence, stableEvidenceHash };
