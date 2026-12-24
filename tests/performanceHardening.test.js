const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const mongoose = require("mongoose");

const AlbumCatalog = require("../models/AlbumCatalog");
const Board = require("../models/Board");
const BoardItem = require("../models/BoardItem");
const BoardListen = require("../models/BoardListen");
const Follow = require("../models/Follow");
const Like = require("../models/Like");
const Listen = require("../models/Listen");
const Review = require("../models/Reviews");
const ReviewComment = require("../models/ReviewComment");
const AlbumSubmission = require("../models/AlbumSubmission");
const CommentReport = require("../models/CommentReport");
const TrackRanking = require("../models/TrackRanking");
const UserProfile = require("../models/UserProfile");
const { Connection, Scrobble, AlbumMapping, MappingCase, Job } = require("../models/Listening");

const { readThread } = require("../lib/reviewComments/read");
const { getCommentActivity } = require("../lib/reviewComments/activity");
const { readReportQueue } = require("../lib/reviewComments/moderation");
const { createDiscoveryService } = require("../lib/listening/discovery");
const { persistPage } = require("../lib/listening/worker");
const { buildRankedCatalogSearchPipeline } = require("../routes/utils/catalogSearch");
const { CATALOG_ALBUM_PROJECTION, CATALOG_BOARD_LIST_FIELDS, CATALOG_BOARD_LIST_PROJECTION, leanQuery, normalizeCatalogAlbum } = require("../routes/utils/albumCatalog");
const { listenCalendar, listListens, listUnreviewedAlbums } = require("../routes/utils/listeningDiary");
const { getListenActivity } = require("../routes/utils/listenActivity");
const { getSuggestionActivity } = require("../routes/utils/suggestionActivity");
const { buildNetworkReviewsPipeline } = require("../routes/utils/networkActivity");
const { getRankingActivity } = require("../routes/utils/trackRankings");
const { liveMembershipStages } = require("../routes/utils/boardLibrary");
const { getIpRateLimitKey } = require("../routes/utils/rateLimit");
const { encodeCursor, decodeCursor } = require("../routes/utils/reviewPagination");
const { pickUnplayedAlbum } = require("../routes/utils/boardPick");
const { mutateReviewLike } = require("../routes/utils/reviewInteractions");

const clerkPath = require.resolve("@clerk/express");
const albumRoutePath = require.resolve("../routes/album");
const boardRoutePath = require.resolve("../routes/boards");
const profileRoutePath = require.resolve("../routes/profile");

const ALBUM_ID_A = "11111111-1111-4111-8111-111111111111";
const ALBUM_ID_B = "22222222-2222-4222-8222-222222222222";
const ALBUM_ID_C = "33333333-3333-4333-8333-333333333333";
const REVIEW_ID = "44444444-4444-4444-8444-444444444444";
const COMMENT_ID_1 = "55555555-5555-4555-8555-555555555551";
const COMMENT_ID_2 = "55555555-5555-4555-8555-555555555552";
const REPLY_ID_1 = "66666666-6666-4666-8666-666666666661";
const REPLY_ID_2 = "66666666-6666-4666-8666-666666666662";
const REPLY_ID_3 = "66666666-6666-4666-8666-666666666663";

function makeChain(result, recorder = null) {
  const chain = {
    select(fields) { recorder?.("select", fields); return chain; },
    sort(spec) { recorder?.("sort", spec); return chain; },
    skip(n) { recorder?.("skip", n); return chain; },
    limit(n) { recorder?.("limit", n); return chain; },
    session(s) { recorder?.("session", s); return chain; },
    populate(spec) { recorder?.("populate", spec); return chain; },
    lean() { recorder?.("lean", true); return chain; },
    then(resolve, reject) { return Promise.resolve(result).then(resolve, reject); },
  };
  return chain;
}

function stubMethod(t, target, key, impl) {
  const original = target[key];
  target[key] = impl;
  t.after(() => { target[key] = original; });
}

function findLookupStages(pipeline, from) {
  return pipeline.filter((stage) => stage.$lookup && (!from || stage.$lookup.from === from));
}

function loadRouteWithAuth(t, routePath, getUserId) {
  const previousClerk = require.cache[clerkPath];
  const previousRoute = require.cache[routePath];
  require.cache[clerkPath] = {
    id: clerkPath,
    filename: clerkPath,
    loaded: true,
    exports: {
      getAuth: () => ({ userId: getUserId() }),
      clerkClient: { users: { async getUserList() { return { data: [] }; } } },
    },
  };
  delete require.cache[routePath];
  const router = require(routePath);
  t.after(() => {
    if (previousClerk) require.cache[clerkPath] = previousClerk;
    else delete require.cache[clerkPath];
    if (previousRoute) require.cache[routePath] = previousRoute;
    else delete require.cache[routePath];
  });
  return router;
}

async function invokeRouterHandler(router, method, routePath, req) {
  const layer = router.stack.find((item) => item.route?.path === routePath && item.route.methods[method]);
  assert.ok(layer, `${method.toUpperCase()} ${routePath} must remain registered`);
  const res = {
    statusCode: 200,
    body: null,
    status(statusCode) { this.statusCode = statusCode; return this; },
    json(body) { this.body = body; return this; },
  };
  await layer.route.stack.at(-1).handle(req, res);
  return { status: res.statusCode, body: res.body };
}

test("replyPreviews in readThread collapses N+1 reply queries into one aggregation", async (t) => {
  const reviewObjectId = new mongoose.Types.ObjectId();
  const commentObjId1 = new mongoose.Types.ObjectId();
  const commentObjId2 = new mongoose.Types.ObjectId();
  const topLevel = [
    { _id: commentObjId1, commentId: COMMENT_ID_1, reviewId: reviewObjectId, parentCommentId: null, userId: "u1", body: "First", status: "visible", createdAt: new Date("2026-01-01T00:00:00Z") },
    { _id: commentObjId2, commentId: COMMENT_ID_2, reviewId: reviewObjectId, parentCommentId: null, userId: "u2", body: "Second", status: "visible", createdAt: new Date("2026-01-02T00:00:00Z") },
  ];
  const findCalls = [];
  const aggregateCalls = [];

  stubMethod(t, ReviewComment, "find", (query) => {
    findCalls.push(query);
    if (query.parentCommentId === null) return makeChain(topLevel);
    throw new Error(`Unexpected per-parent ReviewComment.find call: ${JSON.stringify(query)}`);
  });
  stubMethod(t, ReviewComment, "aggregate", async (pipeline) => {
    aggregateCalls.push(pipeline);
    return [
      {
        _id: commentObjId1,
        count: 4,
        previews: [
          { _id: new mongoose.Types.ObjectId(), commentId: REPLY_ID_1, parentCommentId: commentObjId1, userId: "u3", body: "r1", status: "visible", createdAt: new Date("2026-01-01T01:00:00Z") },
          { _id: new mongoose.Types.ObjectId(), commentId: REPLY_ID_2, parentCommentId: commentObjId1, userId: "u4", body: "r2", status: "visible", createdAt: new Date("2026-01-01T02:00:00Z") },
          { _id: new mongoose.Types.ObjectId(), commentId: REPLY_ID_3, parentCommentId: commentObjId1, userId: "u5", body: "r3", status: "visible", createdAt: new Date("2026-01-01T03:00:00Z") },
        ],
      },
    ];
  });

  const result = await readThread(
    { _id: reviewObjectId, reviewId: REVIEW_ID },
    null,
    async (ids) => new Map(ids.map((id) => [id, { userId: id, username: id, imageUrl: "" }])),
  );

  assert.equal(findCalls.length, 1, "only top-level comment query should call ReviewComment.find");
  assert.equal(aggregateCalls.length, 1, "reply previews and counts must be fetched in one aggregation");
  const pipeline = aggregateCalls[0];
  assert.deepEqual(pipeline[0], {
    $match: { reviewId: reviewObjectId, parentCommentId: { $in: [commentObjId1, commentObjId2] }, status: "visible" },
  });
  assert.equal(pipeline.some((stage) => stage.$sort), false, "replyPreviews must use bounded $topN without a separate $sort stage");
  assert.ok(pipeline[1].$project, "replyPreviews must project compact reply fields before grouping");
  assert.deepEqual(pipeline[2], {
    $group: {
      _id: "$parentCommentId",
      count: { $sum: 1 },
      previews: {
        $topN: {
          n: 3,
          sortBy: { createdAt: 1, commentId: 1 },
          output: "$$ROOT",
        },
      },
    },
  });
  assert.equal(pipeline.length, 3, "replyPreviews should not retain a trailing $slice projection");

  assert.equal(result.comments.length, 2);
  assert.equal(result.comments[0].replyCount, 4);
  assert.deepEqual(result.comments[0].replies.map((r) => r.commentId), [REPLY_ID_1, REPLY_ID_2, REPLY_ID_3]);
  assert.ok(result.comments[0].repliesCursor, "cursor must be emitted when replyCount exceeds preview slice");
  assert.equal(result.comments[1].replyCount, 0);
  assert.deepEqual(result.comments[1].replies, []);
  assert.equal(result.comments[1].repliesCursor, null);
});

test("discovery batches MusicBrainz search reference lookups, avoids redundant catalog re-fetch, and batches baselines", async () => {
  const mbid1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
  const mbid2 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
  const mbid3 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3";
  const catalogQueries = [];
  let baselineBatchCalls = 0;

  const albumA = { _id: new mongoose.Types.ObjectId(), albumId: ALBUM_ID_A, title: "Shared Title", artistDisplayName: "Artist", catalogRevision: 1, externalReferences: [{ provider: "musicbrainz", entityType: "release-group", externalId: mbid1 }] };
  const albumB = { _id: new mongoose.Types.ObjectId(), albumId: ALBUM_ID_B, title: "Shared Title", artistDisplayName: "Artist", catalogRevision: 2, externalReferences: [{ provider: "musicbrainz", entityType: "release-group", externalId: mbid2 }] };

  const CatalogStub = {
    find(filter, projection) {
      catalogQueries.push({ filter, projection });
      if (filter.externalReferences?.$elemMatch?.externalId?.$in) {
        return makeChain([albumA, albumB]);
      }
      return makeChain([]);
    },
  };

  const service = createDiscoveryService({
    AlbumCatalog: CatalogStub,
    musicBrainz: {
      searchReleaseGroups: async () => [
        { externalId: mbid1, title: "Shared Title", artistDisplayName: "Artist", sourceUrl: "https://musicbrainz.org/release-group/" + mbid1 },
        { externalId: mbid2, title: "Shared Title", artistDisplayName: "Artist", sourceUrl: "https://musicbrainz.org/release-group/" + mbid2 },
        { externalId: mbid3, title: "Shared Title", artistDisplayName: "Artist", sourceUrl: "https://musicbrainz.org/release-group/" + mbid3 },
      ],
    },
    baselinesForAlbums: async (albums) => {
      baselineBatchCalls += 1;
      return new Map(albums.map((album) => [
        album.albumId,
        { albumId: album.albumId, baselineId: `b-${album.albumId}`, tracklistHash: "hash", catalogRevision: album.catalogRevision, tracks: [{ title: "Track 1" }] },
      ]));
    },
  });

  const result = await service.discover({ artist: "Artist", album: "Shared Title", artistKey: "artist", albumKey: "shared title" });

  const mbidQueries = catalogQueries.filter((q) => q.filter.externalReferences?.$elemMatch?.externalId?.$in);
  const reFetchByAlbumIdQueries = catalogQueries.filter((q) => q.filter.albumId?.$in);
  assert.equal(mbidQueries.length, 1, "all MusicBrainz search hit IDs must be queried in one $in call");
  assert.deepEqual(mbidQueries[0].filter.externalReferences.$elemMatch.externalId.$in, [mbid1, mbid2, mbid3]);
  assert.equal(reFetchByAlbumIdQueries.length, 0, "already-loaded catalog albums must not be re-queried by albumId");
  assert.equal(baselineBatchCalls, 1, "baselines must be resolved in one batched baselinesForAlbums call");
  assert.equal(result.candidates.length, 2);
  assert.ok(result.candidates.every((candidate) => candidate.evidence.some((e) => e.comparisonBasis === "reviewed_standard_baseline")));
});

test("persistPage batches unresolved MappingCase upserts per album and stays retry-safe across transaction replay", async (t) => {
  const connectionId = new mongoose.Types.ObjectId();
  const jobId = new mongoose.Types.ObjectId();
  const now = new Date("2026-06-01T12:00:00Z");

  let attempt = 0;
  const mappingCaseUpserts = [];
  const distinctCalls = [];
  const enqueuedJobs = [];

  stubMethod(t, Job, "updateOne", async (filter, update, opts) => {
    if (opts?.upsert) {
      enqueuedJobs.push(update);
      return { matchedCount: 0, upsertedCount: 1, upsertedId: new mongoose.Types.ObjectId() };
    }
    return { matchedCount: 1 };
  });
  stubMethod(t, Job, "findOne", () => makeChain(null));
  stubMethod(t, Connection, "findOne", () => makeChain({
    _id: connectionId, state: "active", revision: 1,
    windows: [{ start: new Date("2026-05-01T00:00:00Z"), end: null }],
  }));
  stubMethod(t, Connection, "updateOne", async () => ({ matchedCount: 1 }));
  stubMethod(t, AlbumMapping, "findOne", () => makeChain(null));
  const seenIdentityKeys = new Set();
  stubMethod(t, Scrobble, "find", () => makeChain([]));
  stubMethod(t, Scrobble, "findOne", () => makeChain({ _id: new mongoose.Types.ObjectId(), artist: "New Artist", album: "Unmapped LP", track: "Track 1", playedAt: new Date("2026-06-01T10:00:00Z") }));
  stubMethod(t, Scrobble, "updateOne", async (filter) => {
    // Simulate a duplicate scrobble already stored while all other rows insert cleanly.
    if (filter.identityKey && seenIdentityKeys.has(filter.identityKey)) {
      return { upsertedCount: 0, matchedCount: 1 };
    }
    if (filter.identityKey) seenIdentityKeys.add(filter.identityKey);
    return { upsertedCount: 1, upsertedId: new mongoose.Types.ObjectId() };
  });
  stubMethod(t, Scrobble, "distinct", (field, filter) => {
    distinctCalls.push({ field, filter });
    return makeChain([connectionId]);
  });
  stubMethod(t, MappingCase, "findOneAndUpdate", (filter, update) => {
    mappingCaseUpserts.push({ attempt, filter, update });
    const isRejected = String(filter.key || "").includes("rejected lp");
    return makeChain({
      _id: new mongoose.Types.ObjectId(),
      caseId: isRejected ? "case-rejected" : "case-1",
      key: filter.key,
      status: isRejected ? "rejected" : "pending",
      revision: 1,
      listenerCount: 1,
    });
  });

  const rows = [
    { artist: "New Artist", album: "Unmapped LP", track: "Track 1", playedAt: new Date("2026-06-01T10:00:00Z") },
    { artist: "New Artist", album: "Unmapped LP", track: "Track 1", playedAt: new Date("2026-06-01T10:00:00Z") }, // duplicate
    { artist: "New Artist", album: "Unmapped LP", track: "Track 2", playedAt: new Date("2026-06-01T10:04:00Z") },
    { artist: "New Artist", album: "Unmapped LP", track: "Track 3", playedAt: new Date("2026-06-01T10:08:00Z") },
    { artist: "Other Artist", album: "Rejected LP", track: "Track A", playedAt: new Date("2026-06-01T10:12:00Z") },
    { artist: "Other Artist", album: "Rejected LP", track: "Track B", playedAt: new Date("2026-06-01T10:16:00Z") },
  ];

  const sessionFactory = async () => ({
    async withTransaction(fn) {
      // Simulate MongoDB transient transaction abort + replay on attempt 1.
      attempt = 1;
      seenIdentityKeys.clear();
      await fn();
      mappingCaseUpserts.length = 0;
      distinctCalls.length = 0;
      enqueuedJobs.length = 0;
      seenIdentityKeys.clear();
      attempt = 2;
      await fn();
    },
    async endSession() {},
  });

  const summary = await persistPage({
    connectionId,
    revision: 1,
    rows,
    from: new Date("2026-06-01T00:00:00Z"),
    to: new Date("2026-06-01T23:59:59Z"),
    clock: () => now,
    job: { _id: jobId, leaseToken: "lease-1" },
    leaseMs: 60_000,
    sessionFactory,
  });

  assert.equal(summary.inserted, 5);
  assert.equal(summary.existing, 1);
  assert.equal(mappingCaseUpserts.length, 2, "6 rows across 2 distinct unmapped albums must perform 2 MappingCase upserts");
  const pendingUpsert = mappingCaseUpserts.find((u) => !String(u.filter.key).includes("rejected lp"));
  const rejectedUpsert = mappingCaseUpserts.find((u) => String(u.filter.key).includes("rejected lp"));
  assert.equal(pendingUpsert.update.$inc.encounterCount, 3, "duplicate scrobble must not increment encounterCount");
  assert.equal(rejectedUpsert.update.$inc.encounterCount, 2, "rejected case must still accumulate encounterCount");
  assert.equal(distinctCalls.length, 2, "one Scrobble.distinct per distinct unresolved album");
  assert.equal(enqueuedJobs.length, 1, "discovery job should be enqueued only for the pending case, not the rejected one");
});

test("PUT /profile/me batches favoriteAlbumIds into one AlbumCatalog.find call and preserves order and errors", async (t) => {
  const findCalls = [];
  const docA = { _id: new mongoose.Types.ObjectId(), albumId: ALBUM_ID_A };
  const docB = { _id: new mongoose.Types.ObjectId(), albumId: ALBUM_ID_B };
  let savedFavorites = null;

  const router = loadRouteWithAuth(t, profileRoutePath, () => "user_1");
  stubMethod(t, AlbumCatalog, "findOne", () => {
    throw new Error("PUT /profile/me must batch favorites via AlbumCatalog.find, not per-ID findOne");
  });
  stubMethod(t, AlbumCatalog, "find", (filter, projection) => {
    const events = [];
    findCalls.push({ filter, projection, events });
    const ids = filter.albumId?.$in || [];
    const rows = [docA, docB].filter((doc) => ids.includes(doc.albumId));
    return makeChain(rows, (op, val) => events.push([op, val]));
  });
  const emptyProfile = {
    userId: "user_1",
    bio: "",
    spotifyProfileUrl: "",
    isPrivate: false,
    pinnedReviewId: null,
    pinnedBoardId: null,
    favoriteAlbums: [],
  };
  stubMethod(t, UserProfile, "findOneAndUpdate", (_filter, update) => {
    savedFavorites = update.$set.favoriteAlbums;
    return makeChain(emptyProfile);
  });
  stubMethod(t, UserProfile, "findOne", () => makeChain(emptyProfile));
  stubMethod(t, Board, "countDocuments", async () => 0);
  stubMethod(t, BoardItem, "distinct", async () => []);
  stubMethod(t, BoardListen, "aggregate", async () => []);
  stubMethod(t, Review, "aggregate", async () => []);
  stubMethod(t, Follow, "countDocuments", async () => 0);
  stubMethod(t, Follow, "exists", async () => null);

  const okRes = await invokeRouterHandler(router, "put", "/me", {
    userId: "user_1",
    body: { favoriteAlbumIds: [ALBUM_ID_B, ALBUM_ID_A] },
  });
  assert.equal(okRes.status, 200);
  assert.equal(findCalls.length, 1);
  assert.equal(findCalls[0].projection, "_id albumId");
  assert.ok(findCalls[0].events.some(([op]) => op === "lean"));
  assert.deepEqual(savedFavorites, [
    { albumCatalogId: docB._id, rank: 0 },
    { albumCatalogId: docA._id, rank: 1 },
  ]);

  const missingRes = await invokeRouterHandler(router, "put", "/me", {
    userId: "user_1",
    body: { favoriteAlbumIds: [ALBUM_ID_A, ALBUM_ID_C] },
  });
  assert.equal(missingRes.status, 404);
  assert.equal(missingRes.body.error, "Album not found");

  const invalidRes = await invokeRouterHandler(router, "put", "/me", {
    userId: "user_1",
    body: { favoriteAlbumIds: ["not-a-uuid"] },
  });
  assert.equal(invalidRes.status, 400);
});

test("catalog search, diary, activity, ranking, and board $lookup pipelines project compact album fields without fieldProvenance", async (t) => {
  const prevComments = process.env.REVIEW_COMMENTS_ENABLED;
  process.env.REVIEW_COMMENTS_ENABLED = "true";
  t.after(() => {
    if (prevComments === undefined) delete process.env.REVIEW_COMMENTS_ENABLED;
    else process.env.REVIEW_COMMENTS_ENABLED = prevComments;
  });

  // 1. Catalog ranked search pipeline
  const searchPipeline = buildRankedCatalogSearchPipeline("radiohead", { limit: 20 });
  assert.ok(searchPipeline.some((stage) => stage.$limit === 20), "search pipeline must honor options.limit");
  const finalProject = searchPipeline.at(-1).$project;
  assert.equal(finalProject._id, 0);
  assert.equal(finalProject.fieldProvenance, undefined);
  assert.equal(finalProject.searchRank, undefined);
  for (const field of Object.keys(CATALOG_ALBUM_PROJECTION)) {
    assert.equal(finalProject[field], 1, `search pipeline must project ${field}`);
  }

  // 2. listenCalendar omits tracks and fieldProvenance
  const listenPipelines = [];
  stubMethod(t, Listen, "aggregate", async (pipeline) => { listenPipelines.push(pipeline); return []; });
  await listenCalendar("u1", { month: "2026-05" });
  const calLookup = findLookupStages(listenPipelines[0], AlbumCatalog.collection.name)[0];
  assert.ok(calLookup?.$lookup?.pipeline?.[0]?.$project, "listenCalendar lookup must project album fields");
  assert.equal(calLookup.$lookup.pipeline[0].$project.tracks, undefined, "listenCalendar must omit tracks array");
  assert.equal(calLookup.$lookup.pipeline[0].$project.fieldProvenance, undefined);

  // 3. listListens and listUnreviewedAlbums project CATALOG_ALBUM_PROJECTION
  listenPipelines.length = 0;
  await listListens("u1", { limit: "10" });
  const listLookup = findLookupStages(listenPipelines[0], AlbumCatalog.collection.name)[0];
  assert.deepEqual(listLookup.$lookup.pipeline[0].$project, CATALOG_ALBUM_PROJECTION);

  listenPipelines.length = 0;
  await listUnreviewedAlbums("u1", { limit: "4" });
  const unreviewedLookup = findLookupStages(listenPipelines[0], AlbumCatalog.collection.name)[0];
  assert.deepEqual(unreviewedLookup.$lookup.pipeline[0].$project, CATALOG_ALBUM_PROJECTION);

  // 4. Listen, suggestion, comment, and network activity lookups project CATALOG_ALBUM_PROJECTION
  listenPipelines.length = 0;
  await getListenActivity(["u1"], 5);
  assert.deepEqual(findLookupStages(listenPipelines[0], AlbumCatalog.collection.name)[0].$lookup.pipeline[0].$project, CATALOG_ALBUM_PROJECTION);

  const suggestionPipelines = [];
  stubMethod(t, AlbumSubmission, "aggregate", async (pipeline) => { suggestionPipelines.push(pipeline); return []; });
  await getSuggestionActivity(["u1"], 5);
  assert.deepEqual(findLookupStages(suggestionPipelines[0], AlbumCatalog.collection.name)[0].$lookup.pipeline[0].$project, CATALOG_ALBUM_PROJECTION);

  const commentPipelines = [];
  stubMethod(t, ReviewComment, "aggregate", async (pipeline) => { commentPipelines.push(pipeline); return []; });
  await getCommentActivity(["u1"], 5, async () => new Map());
  assert.deepEqual(findLookupStages(commentPipelines[0], AlbumCatalog.collection.name)[0].$lookup.pipeline[0].$project, CATALOG_ALBUM_PROJECTION);

  const networkPipeline = buildNetworkReviewsPipeline(["u1"], "viewer_1");
  assert.deepEqual(networkPipeline[0].$match.userId.$in, ["u1"]);
  assert.deepEqual(findLookupStages(networkPipeline, AlbumCatalog.collection.name)[0].$lookup.pipeline[0].$project, CATALOG_ALBUM_PROJECTION);

  // 5. Track ranking lookup projects minimal album fields + trackId/title only
  const rankingPipelines = [];
  stubMethod(t, TrackRanking, "aggregate", async (pipeline) => { rankingPipelines.push(pipeline); return []; });
  await getRankingActivity(["u1"], 5);
  const rankingProject = findLookupStages(rankingPipelines[0], AlbumCatalog.collection.name)[0].$lookup.pipeline[0].$project;
  assert.equal(rankingProject.fieldProvenance, undefined);
  assert.equal(rankingProject.externalReferences, undefined);
  assert.equal(rankingProject["tracks.trackId"], 1);
  assert.equal(rankingProject["tracks.title"], 1);

  // 6. Board liveMembershipStages projects listens and boards sub-pipelines
  const membershipStages = liveMembershipStages({ userId: "u1" });
  const listenLookup = findLookupStages(membershipStages, Listen.collection.name)[0];
  const boardLookup = findLookupStages(membershipStages, Board.collection.name)[0];
  assert.deepEqual(listenLookup.$lookup.pipeline.at(-1).$project, { userId: 1, albumCatalogId: 1, listenedOn: 1 });
  assert.deepEqual(boardLookup.$lookup.pipeline.at(-1).$project, { userId: 1, boardId: 1, title: 1, isDefault: 1 });
});

test("social endpoint, boardPick, and mutateReviewLike use narrow projections and lean()", async (t) => {
  const albumObjectId = new mongoose.Types.ObjectId();
  const recorded = [];
  const router = loadRouteWithAuth(t, albumRoutePath, () => "viewer_1");

  // Album social endpoint
  stubMethod(t, AlbumCatalog, "findOne", (_filter, projection) => {
    recorded.push({ model: "AlbumCatalog.findOne", projection });
    return makeChain({ _id: albumObjectId, albumId: ALBUM_ID_A, tracks: [] }, (op) => recorded.push({ model: "AlbumCatalog.findOne", op }));
  });
  stubMethod(t, Review, "aggregate", async () => []);
  stubMethod(t, Review, "findOne", (_filter, projection) => {
    recorded.push({ model: "Review.findOne", projection });
    return makeChain(null, (op) => recorded.push({ model: "Review.findOne", op }));
  });
  stubMethod(t, Follow, "find", (_filter, projection) => {
    recorded.push({ model: "Follow.find", projection });
    return makeChain([], (op) => recorded.push({ model: "Follow.find", op }));
  });
  stubMethod(t, TrackRanking, "aggregate", async () => []);
  stubMethod(t, BoardItem, "distinct", async () => []);
  stubMethod(t, BoardListen, "aggregate", async () => []);

  const res = await invokeRouterHandler(router, "get", "/album/:albumId/social", {
    params: { albumId: ALBUM_ID_A },
  });
  assert.equal(res.status, 200);
  assert.equal(recorded.find((r) => r.model === "AlbumCatalog.findOne" && r.projection)?.projection, "_id albumId tracks.trackId tracks.title");
  assert.ok(recorded.some((r) => r.model === "AlbumCatalog.findOne" && r.op === "lean"));
  assert.equal(recorded.find((r) => r.model === "Review.findOne" && r.projection)?.projection, "rating");
  assert.ok(recorded.some((r) => r.model === "Review.findOne" && r.op === "lean"));
  assert.equal(recorded.find((r) => r.model === "Follow.find" && r.projection)?.projection, "followingId");
  assert.ok(recorded.some((r) => r.model === "Follow.find" && r.op === "lean"));

  // pickUnplayedAlbum uses summary projection + lean()
  const pickCalls = [];
  stubMethod(t, BoardItem, "distinct", async () => [albumObjectId]);
  stubMethod(t, Listen, "distinct", async () => []);
  stubMethod(t, Review, "distinct", async () => []);
  stubMethod(t, AlbumCatalog, "findById", (_id, projection) => makeChain(
    { _id: albumObjectId, albumId: ALBUM_ID_A, title: "Picked", artistDisplayName: "Artist", cover: "" },
    (op) => pickCalls.push({ projection, op }),
  ));
  const picked = await pickUnplayedAlbum("u1");
  assert.equal(picked.album.albumId, ALBUM_ID_A);
  assert.ok(pickCalls.some((c) => c.op === "lean" && c.projection && !c.projection.includes("tracks")));

  // mutateReviewLike projects only "albumId" on AlbumCatalog.findById + lean()
  const likeAlbumCalls = [];
  stubMethod(t, mongoose, "startSession", async () => ({
    async withTransaction(fn) { return fn(); },
    async endSession() {},
  }));
  stubMethod(t, Review, "findOneAndUpdate", () => makeChain({ _id: new mongoose.Types.ObjectId(), reviewId: REVIEW_ID, userId: "author_1", albumCatalogId: albumObjectId }));
  stubMethod(t, Like, "deleteOne", async () => ({ deletedCount: 1 }));
  stubMethod(t, Like, "countDocuments", () => makeChain(0));
  stubMethod(t, AlbumCatalog, "findById", (_id, projection) => {
    likeAlbumCalls.push({ projection });
    return makeChain({ albumId: ALBUM_ID_A }, (op) => likeAlbumCalls.push({ op }));
  });
  const likeResult = await mutateReviewLike(REVIEW_ID, "viewer_1", false);
  assert.equal(likeResult.likedByViewer, false);
  assert.equal(likeResult.albumId, ALBUM_ID_A);
  assert.equal(likeAlbumCalls[0].projection, "albumId");
  assert.ok(likeAlbumCalls.some((c) => c.op === "lean"));

  // leanQuery safely passes through stub Promises without .lean()
  const plainPromise = Promise.resolve("ok");
  assert.equal(await leanQuery(plainPromise), "ok");
});

test("getIpRateLimitKey short-circuits req.ip without touching x-forwarded-for and falls back cleanly", () => {
  const reqWithIp = {
    ip: "203.0.113.10",
    headers: {
      get "x-forwarded-for"() {
        throw new Error("x-forwarded-for should not be read when req.ip is already populated");
      },
    },
  };
  assert.equal(getIpRateLimitKey(reqWithIp), "ip:203.0.113.10");

  const reqForwarded = {
    headers: { "x-forwarded-for": " 198.51.100.7 , 10.0.0.1 " },
  };
  assert.equal(getIpRateLimitKey(reqForwarded), "ip:198.51.100.7");

  assert.equal(getIpRateLimitKey({}), "ip:unknown");
});

test("memoized review pagination cursor key round-trips cleanly and invalidates when secret rotates", (t) => {
  const originalClerk = process.env.CLERK_SECRET_KEY;
  const originalCursor = process.env.REVIEW_CURSOR_SECRET;
  t.after(() => {
    if (originalClerk === undefined) delete process.env.CLERK_SECRET_KEY;
    else process.env.CLERK_SECRET_KEY = originalClerk;
    if (originalCursor === undefined) delete process.env.REVIEW_CURSOR_SECRET;
    else process.env.REVIEW_CURSOR_SECRET = originalCursor;
  });

  delete process.env.REVIEW_CURSOR_SECRET;
  process.env.CLERK_SECRET_KEY = "secret-alpha";
  const expected = { sort: "recent", scope: "album:test", search: "" };
  const payload = { v: 1, ...expected, date: "2026-06-01T00:00:00.000Z", id: "665b0f4e2d3f4a1b2c3d4e5f" };
  const token1 = encodeCursor(payload);
  const token2 = encodeCursor(payload);
  assert.equal(String(decodeCursor(token1, expected).id), "665b0f4e2d3f4a1b2c3d4e5f");
  assert.equal(String(decodeCursor(token2, expected).id), "665b0f4e2d3f4a1b2c3d4e5f");

  process.env.CLERK_SECRET_KEY = "secret-beta";
  const rotatedToken = encodeCursor(payload);
  assert.throws(() => decodeCursor(token1, expected), "rotating secret must immediately invalidate memoized cipher key");
  assert.equal(String(decodeCursor(rotatedToken, expected).id), "665b0f4e2d3f4a1b2c3d4e5f");
});

test("normalizeCatalogAlbum fills nested Mongoose schema defaults on sparse lean albums", () => {
  const normalized = normalizeCatalogAlbum({
    albumId: ALBUM_ID_A,
    title: "Sparse Legacy LP",
    artistDisplayName: "Legacy Artist",
    artistCredits: [{ name: "Legacy Artist" }],
    tracks: [{ trackId: "t-1", title: "Track One" }],
    externalReferences: [{ provider: "musicbrainz", entityType: "release-group", externalId: "11111111-1111-4111-8111-111111111111" }],
  });
  assert.deepEqual(normalized.artistCredits, [{ name: "Legacy Artist", role: "main" }]);
  assert.deepEqual(normalized.tracks, [{
    trackId: "t-1",
    title: "Track One",
    discNumber: 1,
    trackNumber: 1,
    durationMs: 0,
    artistDisplayName: "",
  }]);
  assert.deepEqual(normalized.externalReferences, [{
    provider: "musicbrainz",
    entityType: "release-group",
    externalId: "11111111-1111-4111-8111-111111111111",
    url: "",
  }]);
});

test("readReportQueue deduplicates distinct lean ObjectId instances by value before AlbumCatalog.find", async (t) => {
  const sharedAlbumHex = new mongoose.Types.ObjectId().toHexString();
  const reviewId1 = new mongoose.Types.ObjectId();
  const reviewId2 = new mongoose.Types.ObjectId();
  const albumQueries = [];

  stubMethod(t, CommentReport, "aggregate", async () => [{
    total: [{ count: 2 }],
    page: [
      {
        _id: new mongoose.Types.ObjectId(),
        reportCount: 1,
        firstReportedAt: new Date("2026-06-01T00:00:00Z"),
        reasonCounts: [{ reason: "spam", count: 1 }],
        comment: { commentId: COMMENT_ID_1, reviewId: reviewId1, userId: "u1", body: "a", status: "visible", createdAt: new Date("2026-06-01T00:00:00Z") },
        reports: [],
      },
      {
        _id: new mongoose.Types.ObjectId(),
        reportCount: 1,
        firstReportedAt: new Date("2026-06-01T00:01:00Z"),
        reasonCounts: [{ reason: "spam", count: 1 }],
        comment: { commentId: COMMENT_ID_2, reviewId: reviewId2, userId: "u2", body: "b", status: "visible", createdAt: new Date("2026-06-01T00:01:00Z") },
        reports: [],
      },
    ],
  }]);
  stubMethod(t, Review, "find", () => makeChain([
    { _id: reviewId1, reviewId: REVIEW_ID, userId: "a1", rating: 4, reviewText: "r1", albumCatalogId: new mongoose.Types.ObjectId(sharedAlbumHex) },
    { _id: reviewId2, reviewId: "44444444-4444-4444-8444-444444444445", userId: "a2", rating: 5, reviewText: "r2", albumCatalogId: new mongoose.Types.ObjectId(sharedAlbumHex) },
  ]));
  stubMethod(t, AlbumCatalog, "find", (filter, projection) => {
    albumQueries.push({ filter, projection });
    return makeChain([{ _id: new mongoose.Types.ObjectId(sharedAlbumHex), albumId: ALBUM_ID_A, title: "Shared", artistDisplayName: "Artist" }]);
  });

  const queue = await readReportQueue({ limit: 20 }, async () => new Map());
  assert.equal(queue.items.length, 2);
  assert.equal(albumQueries.length, 1);
  assert.equal(albumQueries[0].filter._id.$in.length, 1, "identical ObjectId values must be deduplicated");
});

test("frontend pages wrap deferred lazy subtrees in LazyChunkBoundary while keeping ReviewForm and ListenQueueEditor eager", () => {
  const readFront = (rel) => fs.readFileSync(path.join(__dirname, "../frontend/src", rel), "utf8");

  const boundary = readFront("Components/LazyChunkBoundary.jsx");
  assert.match(boundary, /getDerivedStateFromError/);
  assert.match(boundary, /<Suspense fallback=/);

  const account = readFront("Pages/Account.jsx");
  assert.match(account, /const LastfmConnectionPanel = lazy\(/);
  assert.match(account, /const DiaryCalendar = lazy\(/);
  assert.match(account, /const ProfileRankings = lazy\(/);
  assert.match(account, /const ProfileStats = lazy\(/);
  assert.match(account, /<LazyChunkBoundary /);

  const albumDetail = readFront("Components/AlbumDetail.jsx");
  assert.match(albumDetail, /import ReviewForm from "\.\/ReviewForm";/, "ReviewForm must remain eagerly mounted to preserve hidden draft/submit state");
  assert.match(albumDetail, /const ListenForm = lazy\(/);
  assert.match(albumDetail, /const TrackRanking = lazy\(/);
  assert.match(albumDetail, /<LazyChunkBoundary /);

  const editor = readFront("Pages/SuggestionEditor.jsx");
  assert.match(editor, /const SuggestionForm = lazy\(/);
  assert.match(editor, /const CorrectionForm = lazy\(/);
  assert.match(editor, /const GenreSuggestionForm = lazy\(/);
  assert.match(editor, /<LazyChunkBoundary /);

  const moderation = readFront("Pages/ModerationSuggestions.jsx");
  assert.match(moderation, /const GenreModeratorDecision = lazy\(/);
  assert.match(moderation, /const BaselineReviewPanel = lazy\(/);
  assert.match(moderation, /<LazyChunkBoundary /);

  const boardDetail = readFront("Pages/BoardDetail.jsx");
  assert.match(boardDetail, /const BoardListens = lazy\(/);
  assert.match(boardDetail, /<LazyChunkBoundary/);
  assert.doesNotMatch(boardDetail, /fallback=\{null\}/, "BoardListens modal must render visible loading feedback while chunk loads");

  const frontPage = readFront("Pages/FrontPage.jsx");
  assert.match(frontPage, /import \{ ListenQueueEditor \} from "\.\.\/features\/queue\/ListenQueue";/, "ListenQueueEditor stays eager on FrontPage to avoid a signed-in waterfall");
  assert.match(frontPage, /useMemo\(\(\) => uniqueAlbums\(/);
});

test("profile endpoints compute lightweight deduplicated savedCount/boardCount and zero-out private profiles without querying collections", async (t) => {
  const albumIdA = new mongoose.Types.ObjectId();
  const albumIdB = new mongoose.Types.ObjectId();
  const albumIdC = new mongoose.Types.ObjectId();
  const calls = { boardCount: 0, itemDistinct: 0, listenAgg: 0, albumCount: 0, albumFind: 0 };

  let currentViewer = "owner_1";
  const router = loadRouteWithAuth(t, profileRoutePath, () => currentViewer);
  const publicProfile = {
    userId: "owner_1",
    bio: "",
    spotifyProfileUrl: "",
    isPrivate: false,
    favoriteAlbums: [],
    pinnedReviewId: null,
    pinnedBoardId: null,
  };
  let storedProfile = publicProfile;

  stubMethod(t, UserProfile, "exists", async () => ({ _id: new mongoose.Types.ObjectId() }));
  stubMethod(t, UserProfile, "findOne", () => makeChain(storedProfile));
  stubMethod(t, Follow, "countDocuments", async () => 0);
  stubMethod(t, Follow, "exists", async () => null);
  stubMethod(t, Review, "aggregate", async () => []);
  stubMethod(t, Board, "countDocuments", async (filter) => {
    calls.boardCount += 1;
    assert.deepEqual(filter, { userId: storedProfile.userId });
    return 3;
  });
  stubMethod(t, BoardItem, "distinct", async (field, filter) => {
    calls.itemDistinct += 1;
    assert.equal(field, "albumCatalogId");
    assert.deepEqual(filter, { userId: storedProfile.userId });
    return [albumIdA, albumIdB];
  });
  stubMethod(t, BoardListen, "aggregate", async (pipeline) => {
    calls.listenAgg += 1;
    assert.deepEqual(pipeline[0], { $match: { userId: storedProfile.userId } });
    assert.deepEqual(pipeline.at(-1), { $group: { _id: "$albumCatalogId" } });
    // albumIdB overlaps with BoardItem (must deduplicate), albumIdC is listen-only.
    return [{ _id: new mongoose.Types.ObjectId(albumIdB.toHexString()) }, { _id: albumIdC }];
  });
  stubMethod(t, AlbumCatalog, "countDocuments", async (filter) => {
    calls.albumCount += 1;
    assert.equal(filter._id.$in.length, 3, "duplicate ObjectId values across BoardItem and BoardListen must be deduplicated");
    return 3;
  });
  stubMethod(t, AlbumCatalog, "find", () => {
    calls.albumFind += 1;
    throw new Error("profile counts must not hydrate AlbumCatalog documents");
  });

  const meRes = await invokeRouterHandler(router, "get", "/me", { userId: "owner_1" });
  assert.equal(meRes.status, 200);
  assert.equal(meRes.body.savedCount, 3);
  assert.equal(meRes.body.boardCount, 3);
  assert.equal(calls.albumFind, 0);

  // Hidden private profile viewed by another user must return 0/0 without touching boards/saves.
  storedProfile = { ...publicProfile, userId: "private_1", isPrivate: true };
  currentViewer = "stranger_2";
  const beforePrivate = { ...calls };
  const privateRes = await invokeRouterHandler(router, "get", "/:userId", { params: { userId: "private_1" } });
  assert.equal(privateRes.status, 200);
  assert.equal(privateRes.body.isPrivate, true);
  assert.equal(privateRes.body.savedCount, 0);
  assert.equal(privateRes.body.boardCount, 0);
  assert.deepEqual(calls, beforePrivate, "hidden private profile must never query Board, BoardItem, BoardListen, or AlbumCatalog counts");

  // Library count failure must degrade to null counts instead of 500-ing the whole profile.
  storedProfile = publicProfile;
  currentViewer = "owner_1";
  stubMethod(t, Board, "countDocuments", async () => { throw new Error("transient count failure"); });
  const degradedRes = await invokeRouterHandler(router, "get", "/me", { userId: "owner_1" });
  assert.equal(degradedRes.status, 200);
  assert.equal(degradedRes.body.savedCount, null);
  assert.equal(degradedRes.body.boardCount, null);
});

test("GET /boards and GET /profile/:userId/boards project CATALOG_BOARD_LIST_FIELDS without tracks or externalReferences", async (t) => {
  const boardDoc = {
    _id: new mongoose.Types.ObjectId(),
    boardId: "11111111-1111-4111-8111-111111111111",
    userId: "owner_1",
    title: "Late Night",
    description: "",
    isDefault: true,
    createdAt: new Date("2026-06-01T00:00:00Z"),
    updatedAt: new Date("2026-06-01T00:00:00Z"),
  };
  const albumDoc = {
    _id: new mongoose.Types.ObjectId(),
    albumId: ALBUM_ID_A,
    title: "Compact LP",
    artistDisplayName: "Artist",
    artistCredits: [{ name: "Artist", role: "main" }],
    releaseDate: "2026-01-01",
    releaseYear: 2026,
    cover: "https://example.test/cover.jpg",
  };
  const populateSelects = [];
  const listenPipelines = [];

  stubMethod(t, Board, "findOne", () => makeChain(boardDoc));
  stubMethod(t, Board, "find", () => makeChain([boardDoc]));
  stubMethod(t, BoardItem, "find", () => makeChain(
    [{ boardId: boardDoc._id, userId: "owner_1", albumCatalogId: albumDoc, savedAt: new Date("2026-06-01T00:00:00Z") }],
    (op, val) => { if (op === "populate") populateSelects.push(val.select); },
  ));
  stubMethod(t, BoardListen, "aggregate", async (pipeline) => {
    listenPipelines.push(pipeline);
    return [];
  });
  const BoardItemNote = require("../models/BoardItemNote");
  stubMethod(t, BoardItemNote, "find", () => makeChain([]));
  stubMethod(t, UserProfile, "exists", async () => ({ _id: new mongoose.Types.ObjectId() }));
  stubMethod(t, UserProfile, "findOne", () => makeChain({ userId: "owner_1", isPrivate: false }));

  const boardsRouter = loadRouteWithAuth(t, boardRoutePath, () => "owner_1");
  const ownerRes = await invokeRouterHandler(boardsRouter, "get", "/", { userId: "owner_1" });
  assert.equal(ownerRes.status, 200);
  assert.equal(ownerRes.body[0].explicitSaveCount, 1);
  assert.equal(ownerRes.body[0].itemCount, 1);
  assert.equal(ownerRes.body[0].previewAlbums[0].albumId, ALBUM_ID_A);
  assert.equal(Object.hasOwn(ownerRes.body[0], "albums"), false, "GET /boards omits full albums array");
  assert.equal(populateSelects[0], CATALOG_BOARD_LIST_FIELDS);
  assert.deepEqual(findLookupStages(listenPipelines[0], AlbumCatalog.collection.name)[0].$lookup.pipeline[0].$project, CATALOG_BOARD_LIST_PROJECTION);
  assert.equal(CATALOG_BOARD_LIST_PROJECTION.releaseType, 1);
  assert.equal(CATALOG_BOARD_LIST_PROJECTION.catalogSource, 1);
  assert.equal(CATALOG_BOARD_LIST_PROJECTION.label, 1);
  assert.equal(CATALOG_BOARD_LIST_PROJECTION.tracks, undefined);
  assert.equal(CATALOG_BOARD_LIST_PROJECTION.externalReferences, undefined);
  assert.equal(CATALOG_BOARD_LIST_PROJECTION.fieldProvenance, undefined);

  const profileRouter = loadRouteWithAuth(t, profileRoutePath, () => "viewer_2");
  const publicRes = await invokeRouterHandler(profileRouter, "get", "/:userId/boards", { params: { userId: "owner_1" } });
  assert.equal(publicRes.status, 200);
  assert.equal(publicRes.body[0].albums[0].albumId, ALBUM_ID_A, "GET /profile/:userId/boards preserves albums contract");
  assert.equal(populateSelects[1], CATALOG_BOARD_LIST_FIELDS);
  assert.deepEqual(findLookupStages(listenPipelines[1], AlbumCatalog.collection.name)[0].$lookup.pipeline[0].$project, CATALOG_BOARD_LIST_PROJECTION);
});

test("AlbumCatalog declares non-unique { releaseType: 1, releaseYear: 1 } compound index for duplicate signals", () => {
  const match = AlbumCatalog.schema.indexes().find(
    ([fields]) => fields.releaseType === 1 && fields.releaseYear === 1 && Object.keys(fields).length === 2,
  );
  assert.ok(match, "AlbumCatalog must declare compound index { releaseType: 1, releaseYear: 1 }");
  assert.equal(Boolean(match[1]?.unique), false, "releaseType + releaseYear index must be non-unique");
});

test("profile tab loader enforces request cancellation, zero cross-profile bleed, scoped updates, and count reconciliation", async () => {
  const helpers = await import("../frontend/src/features/profile/profileTabLoader.js");
  const {
    applyScopedTabUpdate,
    buildProfileScopeKey,
    buildTabRequestKey,
    createInitialTabState,
    createTabRequestGate,
    resolveDisplayedCount,
    resolveProfileTabState,
  } = helpers;

  // Request gate aborts prior requests on tab switch, retry, or unmount.
  const gate = createTabRequestGate();
  const firstTicket = gate.begin();
  assert.equal(gate.isCurrent(firstTicket), true);
  const secondTicket = gate.begin();
  assert.equal(firstTicket.signal.aborted, true);
  assert.equal(gate.isCurrent(firstTicket), false);
  assert.equal(gate.isCurrent(secondTicket), true);
  gate.cancel();
  assert.equal(secondTicket.signal.aborted, true);
  assert.equal(gate.isCurrent(secondTicket), false);

  // Scope key separates public profiles, own profile, and viewer sign-in transitions.
  const scopeA = buildProfileScopeKey({ isPublicProfile: true, publicUserId: "alice", isSignedIn: true, viewerId: "u1" });
  const scopeB = buildProfileScopeKey({ isPublicProfile: true, publicUserId: "bob", isSignedIn: true, viewerId: "u1" });
  const scopeSignedOut = buildProfileScopeKey({ isPublicProfile: true, publicUserId: "alice", isSignedIn: false, viewerId: "" });
  assert.notEqual(scopeA, scopeB);
  assert.notEqual(scopeA, scopeSignedOut);

  // Switching profiles immediately masks prior-user cached data before effects run.
  const loadedAlice = {
    scopeKey: scopeA,
    path: "/profile/alice/saved",
    revision: 0,
    status: "ready",
    data: [{ albumId: ALBUM_ID_A }],
    error: "",
  };
  assert.equal(resolveProfileTabState(loadedAlice, { scopeKey: scopeA, path: "/profile/alice/saved", enabled: true }).data.length, 1);
  const maskedForBob = resolveProfileTabState(loadedAlice, { scopeKey: scopeB, path: "/profile/bob/saved", enabled: false });
  assert.equal(maskedForBob.status, "idle");
  assert.deepEqual(maskedForBob.data, []);
  assert.equal(maskedForBob.isLoading, false);
  assert.equal(maskedForBob.error, "");

  // When a tab becomes enabled while idle, isLoading starts true on the first frame (no empty-state flash).
  const firstFrameLoading = resolveProfileTabState(createInitialTabState(), { scopeKey: scopeB, path: "/profile/bob/saved", enabled: true });
  assert.equal(firstFrameLoading.isLoading, true);

  // Scoped mutation updater ignores cross-profile writes and unloaded tabs.
  const ignoredCrossProfile = applyScopedTabUpdate(loadedAlice, {
    scopeKey: scopeB,
    path: "/profile/alice/saved",
    updater: () => [],
  });
  assert.equal(ignoredCrossProfile, loadedAlice);
  const idleState = createInitialTabState();
  assert.equal(applyScopedTabUpdate(idleState, { scopeKey: scopeA, path: "/profile/alice/saved", updater: () => [{ albumId: ALBUM_ID_B }] }), idleState);
  const updatedAlice = applyScopedTabUpdate(loadedAlice, {
    scopeKey: scopeA,
    path: "/profile/alice/saved",
    updater: (items) => [...items, { albumId: ALBUM_ID_B }],
  });
  assert.equal(updatedAlice.data.length, 2);

  // Retry bumps revision and produces a distinct request key.
  assert.notEqual(
    buildTabRequestKey({ scopeKey: scopeA, path: "/boards", revision: 0 }),
    buildTabRequestKey({ scopeKey: scopeA, path: "/boards", revision: 1 }),
  );

  // Counts use lightweight profile counts until the tab loads, preserve null when degraded, and reconcile when ready.
  assert.equal(resolveDisplayedCount({ tabStatus: "idle", itemsLength: 0, profileCount: 7 }), 7);
  assert.equal(resolveDisplayedCount({ tabStatus: "loading", itemsLength: 0, profileCount: 7 }), 7);
  assert.equal(resolveDisplayedCount({ tabStatus: "error", itemsLength: 0, profileCount: 7 }), 7);
  assert.equal(resolveDisplayedCount({ tabStatus: "idle", itemsLength: 0, profileCount: null }), null);
  assert.equal(resolveDisplayedCount({ tabStatus: "ready", itemsLength: 8, profileCount: null }), 8);

  // Account.jsx defers tab-only fetches (/saved, /boards, /profile/me/network) out of mount Promise.allSettled
  // and keeps isPrivateProfile independent of transient action errors.
  const accountSource = fs.readFileSync(path.join(__dirname, "../frontend/src/Pages/Account.jsx"), "utf8");
  assert.match(accountSource, /sort=recent&limit=\$\{REVIEW_PREVIEW_LIMIT\}/, "Account mount recent preview must pass limit");
  assert.match(accountSource, /const isProfileLoaded = loadedScopeKey === profileScopeKey && !isLoading;/);
  assert.match(accountSource, /const isPrivateProfile = isPublicProfile && isProfileLoaded && profile\.isPrivate && !profile\.isCurrentUser;/);
  assert.match(accountSource, /enabled:\s*canLoadProfileSections && activeTab === "saved"/);
  assert.match(accountSource, /enabled:\s*canLoadProfileSections && activeTab === "boards"/);
  assert.match(accountSource, /enabled:\s*canLoadProfileSections && !isPublicProfile && activeTab === "network"/);
  assert.match(accountSource, /savedCount:\s*typeof profileData\.savedCount === "number"/);
  assert.match(accountSource, /boardCount:\s*typeof profileData\.boardCount === "number"/);
});
