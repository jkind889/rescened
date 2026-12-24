const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const test = require("node:test");
const { once } = require("node:events");
const express = require("express");
const mongoose = require("mongoose");
const { MongoMemoryReplSet } = require("mongodb-memory-server");
const AlbumCatalog = require("../models/AlbumCatalog");
const Board = require("../models/Board");
const BoardItem = require("../models/BoardItem");
const BoardListen = require("../models/BoardListen");
const Listen = require("../models/Listen");
const ListenCreation = require("../models/ListenCreation");
const UserProfile = require("../models/UserProfile");
const Review = require("../models/Reviews");
const { DiaryAlbumFence } = require("../models/AutomaticListen");
const { BOARD_ORDER_LIMIT } = require("../routes/utils/boardOrder");

const enabled = process.env.RUN_MONGO_INTEGRATION === "true";
const models = [AlbumCatalog, Board, BoardItem, BoardListen, Listen, ListenCreation, UserProfile, Review, DiaryAlbumFence];
let replSet;
let server;
let baseUrl;
let owner;
let albums;

async function request(method, path, options = {}) {
  const headers = { "x-test-user": options.userId === undefined ? owner : options.userId };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  if (options.key) headers["Idempotency-Key"] = options.key;
  const response = await fetch(`${baseUrl}${path}`, {
    method, headers, ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  return { status: response.status, body: await response.json() };
}
function ids(list) { return list.map((album) => album.albumId); }
async function createAlbums(count, offset = 0) {
  return AlbumCatalog.create(Array.from({ length: count }, (_, index) => ({
    albumId: crypto.randomUUID(), title: `Ordered album ${offset + index + 1}`, artistDisplayName: "An artist", catalogSource: "manual",
  })));
}
async function createBoard(title = "Top albums") {
  const created = await request("POST", "/boards", { body: { title } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return created.body.boardId;
}
async function save(boardId, album) {
  const saved = await request("POST", `/boards/${boardId}/albums`, { body: { albumId: album.albumId } });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
}
function getBoard(boardId) { return request("GET", `/boards/${boardId}`); }
function setSettings(boardId, body) { return request("PATCH", `/boards/${boardId}`, { body }); }
function reorder(boardId, albumIds, revision) { return request("PUT", `/boards/${boardId}/order`, { body: { albumIds, revision } }); }
// Seeds saves directly so large boards stay fast; album i is saved i minutes in.
async function seedSaves(boardId, list) {
  const board = await Board.findOne({ boardId });
  await BoardItem.insertMany(list.map((album, index) => ({
    userId: owner, boardId: board._id, albumCatalogId: album._id, savedAt: new Date(Date.UTC(2026, 0, 1, 0, index)),
  })));
}
function noInternalIds(body) {
  const serialized = JSON.stringify(body);
  assert.equal(serialized.includes('"_id"'), false);
  assert.equal(serialized.includes("albumOrder"), false);
  assert.equal(serialized.includes("albumCatalogId"), false);
  assert.equal(serialized.includes("interactionRevision"), false);
  for (const album of albums) assert.equal(serialized.includes(String(album._id)), false);
}

test.before(async () => {
  if (!enabled) return;
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(replSet.getUri(), { dbName: "rescened_board_order" });
  await Promise.all(models.map((model) => model.syncIndexes()));
  const clerkPath = require.resolve("@clerk/express");
  const previous = require.cache[clerkPath];
  require.cache[clerkPath] = {
    id: clerkPath, filename: clerkPath, loaded: true,
    exports: {
      getAuth: (req) => ({ userId: req.headers["x-test-user"] || null }),
      clerkClient: { users: { getUserList: async () => ({ data: [] }) } },
    },
  };
  const app = express();
  app.use(express.json());
  app.use("/boards", require("../routes/boards"));
  app.use("/diary", require("../routes/diary"));
  app.use("/profile", require("../routes/profile"));
  if (previous) require.cache[clerkPath] = previous;
  else delete require.cache[clerkPath];
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.beforeEach(async () => {
  if (!enabled) return;
  await Promise.all(models.map((model) => model.deleteMany({})));
  owner = `board-order-${crypto.randomUUID()}`;
  await UserProfile.create({ userId: owner });
  albums = await createAlbums(4);
});

test.after(async () => {
  if (!enabled) return;
  if (server) await new Promise((resolve) => server.close(resolve));
  if (mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  if (replSet) await replSet.stop();
});

const integration = (name, fn) => test(name, { skip: !enabled }, fn);

integration("owners switch to custom order, reorder, and new albums go to the bottom", async () => {
  const [first, second, third, fourth] = albums;
  const boardId = await createBoard();
  for (const album of [first, second, third]) await save(boardId, album);

  const manual = await setSettings(boardId, { orderMode: "manual" });
  assert.equal(manual.status, 200, JSON.stringify(manual.body));
  assert.equal(manual.body.orderMode, "manual");
  assert.equal(manual.body.displayStyle, "grid");
  let board = await getBoard(boardId);
  assert.deepEqual(ids(board.body.albums), [third.albumId, second.albumId, first.albumId], "the seeded order is the date order the board showed");
  assert.equal(board.body.revision, manual.body.revision);

  const reordered = await reorder(boardId, [first.albumId, third.albumId, second.albumId], board.body.revision);
  assert.equal(reordered.status, 200, JSON.stringify(reordered.body));
  assert.deepEqual(ids(reordered.body.albums), [first.albumId, third.albumId, second.albumId]);
  assert.deepEqual(ids(reordered.body.previewAlbums), [first.albumId, third.albumId, second.albumId]);
  assert.equal(reordered.body.orderedCount, 3);
  noInternalIds(reordered.body);

  await save(boardId, fourth);
  board = await getBoard(boardId);
  assert.deepEqual(ids(board.body.albums), [first.albumId, third.albumId, second.albumId, fourth.albumId]);

  const stale = await reorder(boardId, [fourth.albumId, first.albumId, third.albumId, second.albumId], reordered.body.revision);
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, "BOARD_CHANGED");
  const missing = await reorder(boardId, [first.albumId, third.albumId], board.body.revision);
  assert.equal(missing.body.code, "BOARD_CHANGED", "a reorder must list every album");
  const extra = await reorder(boardId, ids(board.body.albums).concat(crypto.randomUUID()), board.body.revision);
  assert.equal(extra.body.code, "BOARD_CHANGED");

  const ranked = await setSettings(boardId, { displayStyle: "ranked" });
  assert.equal(ranked.body.displayStyle, "ranked");
  const dated = await setSettings(boardId, { orderMode: "added" });
  assert.equal(dated.body.orderMode, "added");
  assert.equal(dated.body.displayStyle, "grid", "leaving custom order drops the ranked display");
  assert.equal((await Board.findOne({ boardId })).albumOrder, undefined);
  board = await getBoard(boardId);
  assert.deepEqual(ids(board.body.albums), [fourth.albumId, third.albumId, second.albumId, first.albumId]);
  const notManual = await reorder(boardId, ids(board.body.albums), board.body.revision);
  assert.equal(notManual.status, 400);
  assert.equal(notManual.body.code, "INVALID_BOARD_ORDER");
  const rankedDated = await setSettings(boardId, { displayStyle: "ranked" });
  assert.equal(rankedDated.status, 400);
  assert.equal(rankedDated.body.code, "INVALID_BOARD_ORDER");
});

// All 4! orders, independent of randomly generated public IDs.
function permutations(items) {
  if (!items.length) return [[]];
  return items.flatMap((item, index) => permutations(items.filter((_, i) => i !== index)).map(rest => [item, ...rest]));
}

integration("every four-album permutation preserves membership through retries and remove/rejoin", async () => {
  const boardId = await createBoard();
  await seedSaves(boardId, albums);
  await setSettings(boardId, { orderMode: "manual" });
  const internal = await Board.findOne({ boardId });
  let membership = await BoardItem.find({ boardId: internal._id }).sort({ _id: 1 }).lean();
  const publicToInternal = new Map(albums.map(album => [album.albumId, String(album._id)]));
  for (const order of permutations(ids(albums))) {
    const before = await getBoard(boardId);
    const changed = await reorder(boardId, order, before.body.revision);
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    const after = await getBoard(boardId);
    assert.deepEqual(ids(after.body.albums), order);
    assert.deepEqual(ids(after.body.previewAlbums), order);
    assert.equal(after.body.revision, before.body.revision + 1);
    assert.deepEqual((await Board.findOne({ boardId })).albumOrder.map(String), order.map(id => publicToInternal.get(id)));
    assert.deepEqual(await BoardItem.find({ boardId: internal._id }).sort({ _id: 1 }).lean(), membership, "reorder must not rewrite membership or savedAt");
    const retry = await reorder(boardId, order, before.body.revision);
    assert.deepEqual([retry.status, retry.body.code], [409, "BOARD_CHANGED"]);
    assert.deepEqual((await getBoard(boardId)).body, after.body, "stale retry must not change order or revision");

    const removed = order[1];
    assert.equal((await request("DELETE", `/boards/${boardId}/albums/${removed}`)).status, 200);
    assert.deepEqual(ids((await getBoard(boardId)).body.albums), order.filter(id => id !== removed));
    await save(boardId, albums.find(album => album.albumId === removed));
    const rejoined = await getBoard(boardId);
    assert.deepEqual(ids(rejoined.body.albums), [...order.filter(id => id !== removed), removed]);
    assert.equal(new Set(ids(rejoined.body.albums)).size, albums.length);
    assert.equal(await BoardItem.countDocuments({ boardId: internal._id }), albums.length);
    // The next permutation compares against the new membership timestamps.
    membership = await BoardItem.find({ boardId: internal._id }).sort({ _id: 1 }).lean();
  }
});

integration("a remove racing a reorder drawn before it yields exactly one 409", async () => {
  const boardId = await createBoard();
  for (const album of albums) await save(boardId, album);
  await setSettings(boardId, { orderMode: "manual" });
  const before = await getBoard(boardId);
  const order = ids(before.body.albums).reverse();

  const [removed, reordered] = await Promise.all([
    request("DELETE", `/boards/${boardId}/albums/${order[0]}`),
    reorder(boardId, order, before.body.revision),
  ]);
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  // Whichever commits first, the reorder was drawn before the removal, so the
  // reorder either loses to it, or wins and the removal still applies after.
  const after = await getBoard(boardId);
  assert.equal(ids(after.body.albums).includes(order[0]), false);
  if (reordered.status === 409) {
    assert.equal(reordered.body.code, "BOARD_CHANGED");
    assert.deepEqual(ids(after.body.albums), ids(before.body.albums).filter((id) => id !== order[0]));
  } else {
    assert.equal(reordered.status, 200, JSON.stringify(reordered.body));
    assert.deepEqual(ids(after.body.albums), order.slice(1));
  }
  const stored = (await Board.findOne({ boardId })).albumOrder.map(String);
  assert.equal(stored.length, albums.length - 1, "the removed album left the stored order");

  // Two reorders from the same read: one wins, the other gets 409.
  const results = await Promise.all([
    reorder(boardId, ids(after.body.albums).reverse(), after.body.revision),
    reorder(boardId, ids(after.body.albums), after.body.revision),
  ]);
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 409]);
});

integration("removing an album from one board keeps it on the shelf while another board has it", async () => {
  const [shared, other] = albums;
  const firstBoard = await createBoard("First");
  const secondBoard = await createBoard("Second");
  for (const boardId of [firstBoard, secondBoard]) {
    await save(boardId, shared);
    await save(boardId, other);
    await setSettings(boardId, { orderMode: "manual" });
  }
  assert.equal((await request("DELETE", `/boards/${firstBoard}/albums/${shared.albumId}`)).status, 200);

  const status = await request("GET", `/boards/album/${shared.albumId}`);
  assert.equal(status.body.saved, true);
  assert.deepEqual(status.body.boards.map((board) => board.boardId), [secondBoard]);
  const shelf = await request("GET", "/profile/me/saved");
  assert.ok(ids(shelf.body).includes(shared.albumId));
  assert.deepEqual(ids((await getBoard(firstBoard)).body.albums), [other.albumId]);
  assert.deepEqual(ids((await getBoard(secondBoard)).body.albums).sort(), [shared.albumId, other.albumId].sort());
});

integration("deleting a board removes its stored order with it", async () => {
  const boardId = await createBoard();
  for (const album of albums) await save(boardId, album);
  await setSettings(boardId, { orderMode: "manual", displayStyle: "ranked" });
  assert.equal((await Board.findOne({ boardId })).albumOrder.length, albums.length);
  assert.equal((await request("DELETE", `/boards/${boardId}`)).status, 200);
  assert.equal(await Board.exists({ boardId }), null);
  assert.equal(await Board.countDocuments({ albumOrder: { $in: albums.map((album) => album._id) } }), 0);
  assert.equal((await getBoard(boardId)).status, 404);
});

integration("listen links follow the order rules, and a detached album rejoins at the bottom", async () => {
  const [first, second, third] = albums;
  const boardId = await createBoard();
  await save(boardId, first);
  await save(boardId, second);
  await setSettings(boardId, { orderMode: "manual" });
  const listened = await request("POST", "/diary", {
    key: crypto.randomUUID(), body: { albumId: third.albumId, listenedOn: "2026-10-01", timeZone: "UTC", boardIds: [boardId] },
  });
  assert.equal(listened.status, 201, JSON.stringify(listened.body));
  let board = await getBoard(boardId);
  assert.deepEqual(ids(board.body.albums), [second.albumId, first.albumId, third.albumId]);

  const moved = await reorder(boardId, [third.albumId, second.albumId, first.albumId], board.body.revision);
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal((await request("DELETE", `/diary/${listened.body.listenId}`)).status, 200);
  board = await getBoard(boardId);
  assert.deepEqual(ids(board.body.albums), [second.albumId, first.albumId]);

  const again = await request("POST", "/diary", {
    key: crypto.randomUUID(), body: { albumId: third.albumId, listenedOn: "2026-10-02", timeZone: "UTC", boardIds: [boardId] },
  });
  assert.equal(again.status, 201);
  board = await getBoard(boardId);
  assert.deepEqual(ids(board.body.albums), [second.albumId, first.albumId, third.albumId], "a returning album is new, so it goes last");
});

integration("a board past the order limit cannot switch to custom order", async () => {
  const many = await createAlbums(BOARD_ORDER_LIMIT + 1, 4);
  albums.push(...many);
  const boardId = await createBoard("Everything");
  await seedSaves(boardId, many);
  const refused = await setSettings(boardId, { orderMode: "manual" });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "BOARD_ORDER_LIMIT");
  const board = await Board.findOne({ boardId });
  assert.equal(board.orderMode, "added");
  assert.equal(board.albumOrder, undefined);
  const ranked = await setSettings(boardId, { orderMode: "manual", displayStyle: "ranked", title: "Renamed" });
  assert.equal(ranked.body.code, "BOARD_ORDER_LIMIT");
  assert.equal((await Board.findOne({ boardId })).title, "Everything", "a refused update changes nothing");
});

integration("a manual board that grows past the limit keeps its block, and later albums follow it", async () => {
  const many = await createAlbums(BOARD_ORDER_LIMIT, 4);
  const later = await createAlbums(2, 200);
  albums.push(...many, ...later);
  const boardId = await createBoard("Top 100");
  await seedSaves(boardId, many);
  const manual = await setSettings(boardId, { orderMode: "manual", displayStyle: "ranked" });
  assert.equal(manual.status, 200, JSON.stringify(manual.body));
  const block = ids(many);
  const reordered = await reorder(boardId, block, manual.body.revision);
  assert.equal(reordered.status, 200, JSON.stringify(reordered.body));

  await save(boardId, later[0]);
  await save(boardId, later[1]);
  let board = await getBoard(boardId);
  assert.equal(board.body.itemCount, BOARD_ORDER_LIMIT + 2);
  assert.equal(board.body.orderedCount, BOARD_ORDER_LIMIT);
  assert.deepEqual(ids(board.body.albums).slice(0, BOARD_ORDER_LIMIT), block);
  assert.deepEqual(ids(board.body.albums).slice(BOARD_ORDER_LIMIT), ids(later));
  assert.equal((await Board.findOne({ boardId })).albumOrder.length, BOARD_ORDER_LIMIT);

  // The owner can still arrange the block, and move a later album into it.
  const tooMany = await reorder(boardId, ids(board.body.albums), board.body.revision);
  assert.equal(tooMany.status, 400, "more than the limit is a malformed reorder");
  const promoted = [later[1].albumId, ...block.slice(0, -1)];
  const moved = await reorder(boardId, promoted, board.body.revision);
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  // The displaced album (seeded in January) now follows the block ahead of the newer later[0].
  assert.deepEqual(ids(moved.body.albums), [...promoted, block.at(-1), later[0].albumId]);

  // A removal leaves the block short; the next album still follows the older ones.
  await request("DELETE", `/boards/${boardId}/albums/${promoted[5]}`);
  const [last] = await createAlbums(1, 300);
  albums.push(last);
  await save(boardId, last);
  board = await getBoard(boardId);
  assert.equal(board.body.itemCount, BOARD_ORDER_LIMIT + 2);
  assert.equal(ids(board.body.albums).at(-1), last.albumId);
  assert.equal(board.body.orderedCount, BOARD_ORDER_LIMIT);
  noInternalIds(board.body);
});

integration("public board reads follow the saved order and never contain Mongo IDs", async () => {
  const [first, second, third] = albums;
  const boardId = await createBoard("Ranked");
  for (const album of [first, second, third]) await save(boardId, album);
  const manual = await setSettings(boardId, { orderMode: "manual", displayStyle: "ranked" });
  await reorder(boardId, [second.albumId, third.albumId, first.albumId], manual.body.revision);
  await request("PUT", "/profile/me", { body: { bio: "", spotifyProfileUrl: "", favoriteAlbumIds: [], pinnedReviewId: "", pinnedBoardId: boardId } });

  const visitor = `visitor-${crypto.randomUUID()}`;
  const publicBoard = await request("GET", `/profile/${owner}/boards/${boardId}`, { userId: visitor });
  assert.equal(publicBoard.status, 200, JSON.stringify(publicBoard.body));
  assert.deepEqual(ids(publicBoard.body.albums), [second.albumId, third.albumId, first.albumId]);
  assert.equal(publicBoard.body.displayStyle, "ranked");
  assert.equal(Object.hasOwn(publicBoard.body, "revision"), false);
  noInternalIds(publicBoard.body);

  const boards = await request("GET", `/profile/${owner}/boards`, { userId: visitor });
  const listed = boards.body.find((board) => board.boardId === boardId);
  assert.deepEqual(ids(listed.previewAlbums), [second.albumId, third.albumId, first.albumId]);
  noInternalIds(boards.body);

  const profile = await request("GET", `/profile/${owner}`, { userId: visitor });
  assert.deepEqual(ids(profile.body.pinnedBoard.previewAlbums), [second.albumId, third.albumId, first.albumId]);
  noInternalIds(profile.body.pinnedBoard);

  const ownerList = await request("GET", "/boards");
  noInternalIds(ownerList.body);
});

integration("board lists format every board from one read, matching each board's own read", async () => {
  const [first, second, third, fourth] = albums;
  const manualId = await createBoard("Manual");
  const datedId = await createBoard("Dated");
  for (const album of [first, second, third]) await save(manualId, album);
  for (const album of [third, fourth]) await save(datedId, album);
  const manual = await setSettings(manualId, { orderMode: "manual", displayStyle: "ranked" });
  await reorder(manualId, [third.albumId, first.albumId, second.albumId], manual.body.revision);
  const listened = await request("POST", "/diary", {
    key: crypto.randomUUID(), body: { albumId: fourth.albumId, listenedOn: "2026-10-01", timeZone: "UTC", boardIds: [manualId, datedId] },
  });
  assert.equal(listened.status, 201, JSON.stringify(listened.body));
  // Another user's board must not leak into the owner's list.
  const stranger = `stranger-${crypto.randomUUID()}`;
  await request("POST", "/boards", { userId: stranger, body: { title: "Not yours" } });

  const { formatBoard, formatBoards } = require("../routes/utils/boardLibrary");
  const boards = await Board.find({ userId: owner }).sort({ isDefault: -1, updatedAt: -1 });
  for (const options of [{}, { albums: true }, { albums: true, revision: true }]) {
    assert.deepEqual(await formatBoards(boards, options), await Promise.all(boards.map((board) => formatBoard(board, options))));
  }

  const listedBoards = await request("GET", "/boards");
  assert.equal(listedBoards.status, 200);
  const listedManual = listedBoards.body.find((board) => board.boardId === manualId);
  assert.deepEqual(ids(listedManual.previewAlbums), [third.albumId, first.albumId, second.albumId, fourth.albumId]);
  assert.equal(listedManual.listenCount, 1);
  const listedDated = listedBoards.body.find((board) => board.boardId === datedId);
  assert.deepEqual(new Set(ids(listedDated.previewAlbums)), new Set([third.albumId, fourth.albumId]));
  assert.equal(listedBoards.body.some((board) => board.title === "Not yours"), false);
  noInternalIds(listedBoards.body);

  const publicBoards = await request("GET", `/profile/${owner}/boards`, { userId: stranger });
  assert.deepEqual(ids(publicBoards.body.find((board) => board.boardId === manualId).albums), [third.albumId, first.albumId, second.albumId, fourth.albumId]);
  noInternalIds(publicBoards.body);
  assert.deepEqual(await formatBoards([]), []);
});

integration("profile savedCount/boardCount reflect deduplicated live shelf and board list endpoints trim tracks/externalReferences", async () => {
  const richAlbum = await AlbumCatalog.create({
    albumId: crypto.randomUUID(),
    title: "Tracklist Heavy LP",
    artistDisplayName: "Detailed Artist",
    releaseType: "ep",
    releaseDate: "2026-02-01",
    releaseDatePrecision: "day",
    releaseYear: 2026,
    label: "Test Label",
    cover: "https://example.test/rich.jpg",
    tracks: [
      { trackId: crypto.randomUUID(), discNumber: 1, trackNumber: 1, title: "Opening Track", durationMs: 210000 },
      { trackId: crypto.randomUUID(), discNumber: 1, trackNumber: 2, title: "Second Track", durationMs: 195000 },
    ],
    externalReferences: [
      { provider: "musicbrainz", entityType: "release-group", externalId: crypto.randomUUID(), url: "https://musicbrainz.org/release-group/example" },
    ],
    catalogSource: "manual",
  });
  albums.push(richAlbum);

  const [explicitOnly, listenOnly, doomedAlbum] = albums;
  const boardA = await createBoard("Board A");
  const boardB = await createBoard("Board B");
  await save(boardA, richAlbum);
  await save(boardB, richAlbum); // duplicate across boards must count once
  await save(boardA, explicitOnly);
  await save(boardA, doomedAlbum);
  const listened = await request("POST", "/diary", {
    key: crypto.randomUUID(),
    body: { albumId: listenOnly.albumId, listenedOn: "2026-10-05", timeZone: "UTC", boardIds: [boardB] },
  });
  assert.equal(listened.status, 201, JSON.stringify(listened.body));
  // Delete one album from catalog: savedCount must exclude dangling items just like /saved.
  await AlbumCatalog.deleteOne({ _id: doomedAlbum._id });

  const me = await request("GET", "/profile/me");
  const saved = await request("GET", "/profile/me/saved");
  assert.equal(me.status, 200);
  assert.equal(me.body.savedCount, 3, "deduplicated union of richAlbum, explicitOnly, listenOnly");
  assert.equal(me.body.savedCount, saved.body.length);
  assert.equal(me.body.boardCount, 2);

  // Removing richAlbum from one of two boards must keep savedCount unchanged.
  assert.equal((await request("DELETE", `/boards/${boardA}/albums/${richAlbum.albumId}`)).status, 200);
  const afterOneRemoval = await request("GET", "/profile/me");
  assert.equal(afterOneRemoval.body.savedCount, 3);

  // Trimmed list payloads omit stored tracks[] and externalReferences[] while keeping detail intact.
  const ownerBoards = await request("GET", "/boards");
  assert.equal(ownerBoards.status, 200);
  const ownerBoardB = ownerBoards.body.find((board) => board.boardId === boardB);
  const ownerPreview = ownerBoardB.previewAlbums.find((album) => album.albumId === richAlbum.albumId);
  assert.equal(ownerPreview.title, "Tracklist Heavy LP");
  assert.equal(ownerPreview.cover, "https://example.test/rich.jpg");
  assert.equal(ownerPreview.releaseType, "ep");
  assert.equal(ownerPreview.label, "Test Label");
  assert.equal(ownerPreview.catalogSource, "manual");
  assert.deepEqual(ownerPreview.tracks, []);
  assert.deepEqual(ownerPreview.externalReferences, []);
  assert.equal(ownerBoardB.explicitSaveCount, 1);
  assert.equal(ownerBoardB.itemCount, 2);
  assert.equal(ownerBoardB.listenCount, 1);

  const visitor = `visitor-${crypto.randomUUID()}`;
  const publicBoards = await request("GET", `/profile/${owner}/boards`, { userId: visitor });
  assert.equal(publicBoards.status, 200);
  const publicBoardB = publicBoards.body.find((board) => board.boardId === boardB);
  const publicAlbum = publicBoardB.albums.find((album) => album.albumId === richAlbum.albumId);
  assert.equal(publicAlbum.title, "Tracklist Heavy LP");
  assert.equal(publicAlbum.releaseType, "ep");
  assert.equal(publicAlbum.label, "Test Label");
  assert.equal(publicAlbum.catalogSource, "manual");
  assert.deepEqual(publicAlbum.tracks, []);
  assert.deepEqual(publicAlbum.externalReferences, []);

  // Single board detail still carries full album tracks and externalReferences.
  const detail = await getBoard(boardB);
  const detailAlbum = detail.body.albums.find((album) => album.albumId === richAlbum.albumId);
  assert.equal(detailAlbum.tracks.length, 2);
  assert.equal(detailAlbum.externalReferences.length, 1);

  // Switching to private must return 0/0 to visitors without leaking counts, while owner still sees real counts.
  await request("PATCH", "/profile/me", { body: { isPrivate: true } });
  const hiddenView = await request("GET", `/profile/${owner}`, { userId: visitor });
  assert.equal(hiddenView.status, 200);
  assert.equal(hiddenView.body.isPrivate, true);
  assert.equal(hiddenView.body.savedCount, 0);
  assert.equal(hiddenView.body.boardCount, 0);
  const ownerView = await request("GET", "/profile/me");
  assert.equal(ownerView.body.savedCount, 3);
  assert.equal(ownerView.body.boardCount, 3, "GET /boards lazily created the default board");
});
