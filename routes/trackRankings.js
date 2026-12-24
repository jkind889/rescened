const express = require("express");
const { getAuth } = require("@clerk/express");
const { findAlbumByPublicId } = require("./utils/albumCatalog");
const { albumRankings, deleteRanking, normalizeRankingInput, parseScope, requireTracklist, saveRanking } = require("./utils/trackRankings");
const { trackRankingMutationRateLimit } = require("./utils/rateLimit");

const router = express.Router();
function viewer(req) { try { return getAuth(req).userId || ""; } catch { return ""; } }
function auth(req, res, next) { const userId = viewer(req); if (!userId) return res.status(401).json({ error: "Unauthorized" }); req.userId = userId; next(); }
function fail(res, error, fallback) {
  res.status(error.status || 500).json({ error: error.status ? error.message : fallback, ...(error.code && error.status ? { code: error.code } : {}) });
}

const RANKING_ALBUM_FIELDS = "_id albumId tracks.trackId tracks.title";

// Standings for an album, plus the signed-in viewer's own ranking.
// ?scope=circle limits standings to the viewer and people they follow.
router.get("/album/:albumId", async (req, res) => {
  try {
    const scope = parseScope(req.query.scope);
    const album = await findAlbumByPublicId(req.params.albumId, { select: RANKING_ALBUM_FIELDS, lean: true });
    res.json(await albumRankings(album, viewer(req), scope));
  } catch (error) { fail(res, error, "Failed to fetch track rankings"); }
});

router.put("/album/:albumId", auth, trackRankingMutationRateLimit, async (req, res) => {
  try {
    const album = await findAlbumByPublicId(req.params.albumId, { select: RANKING_ALBUM_FIELDS, lean: true });
    requireTracklist(album);
    const rankedTrackIds = normalizeRankingInput(req.body, album);
    await saveRanking(req.userId, album, rankedTrackIds);
    res.json(await albumRankings(album, req.userId));
  } catch (error) { fail(res, error, "Failed to save track ranking"); }
});

router.delete("/album/:albumId", auth, trackRankingMutationRateLimit, async (req, res) => {
  try {
    const album = await findAlbumByPublicId(req.params.albumId, { select: RANKING_ALBUM_FIELDS, lean: true });
    await deleteRanking(req.userId, album);
    res.json(await albumRankings(album, req.userId));
  } catch (error) { fail(res, error, "Failed to delete track ranking"); }
});

module.exports = router;
