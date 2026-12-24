const crypto = require("node:crypto");
const mongoose = require("mongoose");
const AlbumCatalog = require("../../models/AlbumCatalog");
const Listen = require("../../models/Listen");
const Review = require("../../models/Reviews");
const ListenCreation = require("../../models/ListenCreation");
const BoardListen = require("../../models/BoardListen");
const Board = require("../../models/Board");
const UserProfile = require("../../models/UserProfile");
const { DiaryAlbumFence } = require("../../models/AutomaticListen");
const { CATALOG_ALBUM_FIELDS, CATALOG_ALBUM_PROJECTION, leanQuery, normalizeCatalogAlbum } = require("./albumCatalog");
const { fail, uuid, fields, calendarDate, listeningDate, creationInput, isCalendarDate } = require("./diaryValidation");
const { transaction, claimBoard, touchBoard, syncOrder, claimListen, pruneBoardNote } = require("./boardMutations");
const { ownedBoard } = require("./boardLibrary");
const { removeListenedAlbum } = require("./listenQueue");

const developmentCursorSecret = crypto.randomBytes(32);
let cachedCursorKeySecret = null;
let cachedCursorKey = null;
function cursorKey() {
  const secret = process.env.CLERK_SECRET_KEY || developmentCursorSecret;
  if (cachedCursorKey && cachedCursorKeySecret === secret) return cachedCursorKey;
  cachedCursorKeySecret = secret;
  cachedCursorKey = crypto.createHash("sha256").update(secret).update("rescened:diary:v1").digest();
  return cachedCursorKey;
}

function encodeCursor(row, scope) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", cursorKey(), iv);
  const payload = { v: 1, scope, date: row.listenedOn, createdAt: new Date(row.createdAt).toISOString(), id: String(row._id) };
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(payload)), cipher.final()]);
  return [iv, cipher.getAuthTag(), encrypted].map((part) => part.toString("base64url")).join(".");
}

function decodeCursor(value, scope) {
  try {
    if (typeof value !== "string" || value.length > 4096) throw new Error("cursor");
    const parts = value.split(".");
    if (parts.length !== 3 || parts.some((part) => !/^[A-Za-z0-9_-]+$/.test(part))) throw new Error("cursor");
    const [iv, tag, encrypted] = parts.map((part) => Buffer.from(part, "base64url"));
    if (iv.length !== 12 || tag.length !== 16) throw new Error("cursor");
    const decipher = crypto.createDecipheriv("aes-256-gcm", cursorKey(), iv);
    decipher.setAuthTag(tag);
    const row = JSON.parse(Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8"));
    if (row.v !== 1 || row.scope !== scope || !isCalendarDate(row.date)
        || typeof row.id !== "string" || !/^[0-9a-f]{24}$/.test(row.id)
        || typeof row.createdAt !== "string" || !Number.isFinite(new Date(row.createdAt).getTime())) throw new Error("cursor");
    return { ...row, id: new mongoose.Types.ObjectId(row.id), createdAt: new Date(row.createdAt) };
  } catch {
    throw fail(400, "INVALID_DIARY_CURSOR", "Diary cursor is invalid or belongs to a different list");
  }
}

function serializeListen(listen, album) {
  const normalized = normalizeCatalogAlbum(album);
  if (!normalized?.albumId) return null;
  return {
    listenId: listen.listenId, userId: listen.userId, albumId: normalized.albumId, album: normalized,
    listenedOn: listen.listenedOn, source: listen.source || "manual", createdAt: listen.createdAt, updatedAt: listen.updatedAt,
  };
}

async function serializedListen(listen, session) {
  const album = await leanQuery(AlbumCatalog.findById(listen.albumCatalogId, CATALOG_ALBUM_FIELDS).session(session || null));
  const result = serializeListen(listen, album);
  if (!result) throw fail(404, "ALBUM_NOT_FOUND", "Catalog album not found");
  return result;
}

// Manual and automatic creation for one user's album both write this fence, so
// a duplicate check and an insert in concurrent transactions conflict and retry
// instead of both succeeding unseen.
async function fenceAlbumDiary(userId, albumCatalogId, session) {
  await DiaryAlbumFence.updateOne({ userId, albumCatalogId }, { $inc: { revision: 1 } }, { upsert: true, session });
}

// Internal entry point for automatic publication. The caller owns the
// transaction, receipt, and eligibility checks; source is never client input.
async function createAutomaticListen({ userId, album, listenedOn, session }) {
  if (!session) throw new Error("Automatic listens require a transaction session");
  if (!isCalendarDate(listenedOn)) throw fail(400, "INVALID_LISTEN_DATE", "listenedOn must be a calendar date");
  const [listen] = await Listen.create([{ userId, albumCatalogId: album._id, listenedOn, source: "automatic" }], { session });
  await UserProfile.updateOne({ userId }, { $setOnInsert: { userId } }, { upsert: true, session });
  await removeListenedAlbum(userId, album._id, session);
  return listen;
}

async function createListen(userId, body, key) {
  const input = creationInput(body, key);
  return transaction("DIARY", async (session) => {
    const receipt = await ListenCreation.findOne({ userId, key: input.key }).session(session);
    if (receipt) {
      if (receipt.fingerprint !== input.fingerprint) throw fail(409, "IDEMPOTENCY_CONFLICT", "Idempotency-Key was used with different input");
      const existing = await Listen.findOne({ userId, listenId: receipt.listenId }).session(session);
      if (!existing) throw fail(409, "LISTEN_DELETED", "The listen created with this key has been deleted");
      return { created: false, listen: await serializedListen(existing, session) };
    }
    const album = await leanQuery(AlbumCatalog.findOne({ albumId: input.albumId }, CATALOG_ALBUM_FIELDS).session(session));
    if (!album) throw fail(404, "ALBUM_NOT_FOUND", "Catalog album not found");
    await fenceAlbumDiary(userId, album._id, session);
    const boards = [];
    for (const id of input.boardIds) boards.push(await claimBoard(userId, id, session));
    const [listen] = await Listen.create([{ userId, albumCatalogId: album._id, listenedOn: input.listenedOn }], { session });
    await ListenCreation.create([{ userId, key: input.key, fingerprint: input.fingerprint, listenId: listen.listenId }], { session });
    for (const board of boards) {
      await BoardListen.create([{ userId, boardId: board._id, listenId: listen._id, albumCatalogId: album._id }], { session });
      await syncOrder(board, session);
      await touchBoard(board, session);
    }
    await UserProfile.updateOne({ userId }, { $setOnInsert: { userId } }, { upsert: true, session });
    await removeListenedAlbum(userId, album._id, session);
    return { created: true, listen: serializeListen(listen, album) };
  });
}

async function updateListen(userId, listenId, body) {
  fields(body, ["listenedOn", "timeZone"]);
  const { listenedOn } = listeningDate(body);
  return transaction("DIARY", async (session) => {
    const listen = await claimListen(userId, listenId, session);
    listen.listenedOn = listenedOn;
    await listen.save({ session });
    return serializedListen(listen, session);
  });
}

async function deleteListen(userId, listenId) {
  const id = uuid(listenId, "listen");
  return transaction("DIARY", async (session) => {
    const existing = await Listen.findOne({ userId, listenId: id }).session(session);
    if (!existing) return;
    const memberships = await BoardListen.find({ listenId: existing._id }).session(session);
    const boards = await Board.find({ _id: { $in: memberships.map((row) => row.boardId) }, userId }).sort({ boardId: 1 }).session(session);
    for (const board of boards) {
      await claimBoard(userId, board.boardId, session);
      await touchBoard(board, session);
    }
    // Claiming the listen also catches an attach to a board absent from the
    // snapshot above; the transaction retries with its new membership included.
    const listen = await claimListen(userId, id, session);
    await BoardListen.deleteMany({ listenId: listen._id }, { session });
    await Listen.deleteOne({ _id: listen._id, userId }, { session });
    for (const board of boards) {
      await pruneBoardNote(board, listen.albumCatalogId, session);
      await syncOrder(board, session);
    }
  });
}

async function listListens(userId, query = {}, fixed = {}, { withBoardMembership = false } = {}) {
  // Only the authenticated owner's diary can request membership annotations.
  fields(query, ["albumId", "boardId", "from", "to", "limit", "cursor", ...(withBoardMembership ? ["membershipBoardId"] : [])]);
  const filters = { ...query };
  for (const [key, value] of Object.entries(fixed)) {
    if (filters[key] !== undefined && String(filters[key]).toLowerCase() !== String(value).toLowerCase()) {
      throw fail(400, "INVALID_DIARY_REQUEST", "A filter conflicts with the requested board or album");
    }
    filters[key] = value;
  }
  const albumId = filters.albumId === undefined ? "" : uuid(filters.albumId, "album");
  const from = filters.from === undefined ? "" : calendarDate(filters.from);
  const to = filters.to === undefined ? "" : calendarDate(filters.to);
  if (from && to && from > to) throw fail(400, "INVALID_LISTEN_DATE", "from must not follow to");
  if (filters.limit !== undefined && (typeof filters.limit !== "string" || !/^[1-9]\d*$/.test(filters.limit))) {
    throw fail(400, "INVALID_DIARY_REQUEST", "limit must be a positive integer");
  }
  const limit = Math.min(Number(filters.limit || 20), 50);
  let board;
  if (filters.boardId !== undefined) {
    if (typeof filters.boardId !== "string") throw fail(400, "INVALID_BOARD_ID", "boardId must be a UUID v4 or default");
    if (filters.boardId !== "default") uuid(filters.boardId, "board");
    board = await ownedBoard(userId, filters.boardId, false);
    if (!board) throw fail(404, "BOARD_NOT_FOUND", "Board not found");
  }
  let membershipBoard;
  if (filters.membershipBoardId !== undefined) {
    const id = filters.membershipBoardId;
    if (id !== "default") uuid(id, "board");
    membershipBoard = await ownedBoard(userId, id, false);
    if (!membershipBoard) throw fail(404, "BOARD_NOT_FOUND", "Board not found");
  }
  const scope = JSON.stringify({ userId, albumId, boardId: board?.boardId || "", from, to,
    ...(membershipBoard ? { membershipBoardId: membershipBoard.boardId } : {}),
  });
  const cursor = filters.cursor === undefined ? null : decodeCursor(filters.cursor, scope);
  const match = { userId };
  if (from || to) match.listenedOn = { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) };
  if (albumId) {
    const album = await leanQuery(AlbumCatalog.findOne({ albumId }, "_id"));
    if (!album) throw fail(404, "ALBUM_NOT_FOUND", "Catalog album not found");
    match.albumCatalogId = album._id;
  }
  if (cursor) match.$or = [
    { listenedOn: { $lt: cursor.date } },
    { listenedOn: cursor.date, createdAt: { $lt: cursor.createdAt } },
    { listenedOn: cursor.date, createdAt: cursor.createdAt, _id: { $lt: cursor.id } },
  ];
  const pipeline = [{ $match: match }, { $sort: { listenedOn: -1, createdAt: -1, _id: -1 } }];
  if (board) pipeline.push(
    { $lookup: {
      from: "boardlistens", localField: "_id", foreignField: "listenId",
      pipeline: [{ $match: { boardId: board._id, userId } }], as: "membership",
    } },
    { $match: { "membership.0": { $exists: true } } },
  );
  pipeline.push(
    { $lookup: { from: "albumcatalogs", localField: "albumCatalogId", foreignField: "_id", pipeline: [{ $project: CATALOG_ALBUM_PROJECTION }], as: "album" } },
    { $unwind: "$album" },
    { $limit: limit + 1 },
  );
  if (membershipBoard) pipeline.push({ $lookup: {
    from: "boardlistens", localField: "_id", foreignField: "listenId",
    pipeline: [{ $match: { boardId: membershipBoard._id, userId } }, { $limit: 1 }], as: "selectedBoardMembership",
  } });
  const rows = await Listen.aggregate(pipeline);
  const page = rows.slice(0, limit);
  return {
    listens: page.map((row) => ({
      ...serializeListen(row, row.album),
      ...(membershipBoard ? { inBoard: row.selectedBoardMembership.length > 0 } : {}),
    })),
    nextCursor: rows.length > limit ? encodeCursor(page.at(-1), scope) : null,
  };
}

const CALENDAR_MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;
const MAX_CALENDAR_LISTENS = 400;

const CALENDAR_ALBUM_PROJECTION = Object.freeze({ _id: 0, albumId: 1, title: 1, artistDisplayName: 1, artistCredits: 1, cover: 1 });

// One month of listens grouped by calendar day for the diary calendar view.
// Albums carry only display fields; the full listen is a diary request away.
async function listenCalendar(userId, query = {}) {
  fields(query, ["month"]);
  const month = typeof query.month === "string" ? query.month : "";
  if (!CALENDAR_MONTH.test(month) || month.startsWith("0000")) {
    throw fail(400, "INVALID_DIARY_REQUEST", "month must be a YYYY-MM calendar month");
  }
  const rows = await Listen.aggregate([
    { $match: { userId, listenedOn: { $gte: `${month}-01`, $lte: `${month}-31` } } },
    { $sort: { listenedOn: 1, createdAt: 1, _id: 1 } },
    // Drop listens whose album no longer resolves before limiting, so they
    // never use up the month's quota. Lookups are by _id and a month is small.
    { $lookup: { from: "albumcatalogs", localField: "albumCatalogId", foreignField: "_id", pipeline: [{ $project: CALENDAR_ALBUM_PROJECTION }], as: "album" } },
    { $unwind: "$album" },
    { $match: { "album.albumId": { $type: "string" } } },
    { $limit: MAX_CALENDAR_LISTENS + 1 },
  ]);
  const truncated = rows.length > MAX_CALENDAR_LISTENS;
  const days = new Map();
  for (const row of rows.slice(0, MAX_CALENDAR_LISTENS)) {
    const album = normalizeCatalogAlbum(row.album);
    if (!album?.albumId) continue;
    if (!days.has(row.listenedOn)) days.set(row.listenedOn, []);
    days.get(row.listenedOn).push({
      listenId: row.listenId, listenedOn: row.listenedOn, source: row.source || "manual",
      album: { albumId: album.albumId, title: album.title, artistDisplayName: album.artistDisplayName, artistCredits: album.artistCredits, cover: album.cover },
    });
  }
  const dayList = [...days].map(([date, listens]) => ({ date, listens }));
  return { month, total: dayList.reduce((sum, day) => sum + day.listens.length, 0), limit: MAX_CALENDAR_LISTENS, truncated, days: dayList };
}

const UNREVIEWED_WINDOW_DAYS = 30;

// Albums the user logged in the last 30 days but never reviewed, most recently
// listened first. listenedOn is a calendar date, so compare it as one.
async function listUnreviewedAlbums(userId, query = {}) {
  fields(query, ["limit"]);
  if (query.limit !== undefined && (typeof query.limit !== "string" || !/^[1-9]\d*$/.test(query.limit))) {
    throw fail(400, "INVALID_DIARY_REQUEST", "limit must be a positive integer");
  }
  const limit = Math.min(Number(query.limit || 5), 12);
  const since = new Date(Date.now() - UNREVIEWED_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const rows = await Listen.aggregate([
    { $match: { userId, listenedOn: { $gte: since } } },
    { $sort: { listenedOn: -1, createdAt: -1, _id: -1 } },
    { $group: {
      _id: "$albumCatalogId",
      lastListenedOn: { $first: "$listenedOn" },
      lastCreatedAt: { $first: "$createdAt" },
      listenCount: { $sum: 1 },
    } },
    { $sort: { lastListenedOn: -1, lastCreatedAt: -1, _id: -1 } },
    { $lookup: {
      from: Review.collection.name, localField: "_id", foreignField: "albumCatalogId",
      pipeline: [{ $match: { userId } }, { $limit: 1 }, { $project: { _id: 1 } }], as: "review",
    } },
    { $match: { "review.0": { $exists: false } } },
    { $lookup: { from: AlbumCatalog.collection.name, localField: "_id", foreignField: "_id", pipeline: [{ $project: CATALOG_ALBUM_PROJECTION }], as: "album" } },
    { $unwind: "$album" },
    { $limit: limit },
  ]);
  return {
    albums: rows.map((row) => {
      const album = normalizeCatalogAlbum(row.album);
      return album?.albumId
        ? { albumId: album.albumId, album, lastListenedOn: row.lastListenedOn, listenCount: row.listenCount }
        : null;
    }).filter(Boolean),
  };
}

module.exports = { createAutomaticListen, listUnreviewedAlbums, listenCalendar, createListen, fenceAlbumDiary, updateListen, deleteListen, listListens, serializeListen };
