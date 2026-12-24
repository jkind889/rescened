import { API_BASE_URL } from "../config/api";
import { lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useParams } from "react-router-dom";
import {
  RedirectToSignIn,
  SignInButton,
  UserProfile,
  useAuth,
  useUser,
} from "@clerk/react";
import LikeButton from "../Components/LikeButton";
import ProfileReviewCard from "../Components/ProfileReviewCard";
import AsyncState from "../Components/Loading/AsyncState";
import BoardPreview from "../Components/BoardPreview";
import ShareButton from "../Components/ShareButton";
import CommentCountLink from "../features/comments/CommentCountLink";
import { ListenQueueEditor, UpNextList } from "../features/queue/ListenQueue";
import { getApiErrorMessage } from "../utils/apiErrors";
import { REVIEW_SORTS, REVIEW_SORT_OPTIONS } from "../utils/reviewSorts";
import Cover from "../Components/Cover";
import EditedTag from "../features/reviews/EditedTag";
import useProfileReviews from "../features/reviews/useProfileReviews";
import { MAX_REVIEW_SEARCH_LENGTH, normalizeReviewSearch } from "../features/reviews/profileReviewSearch";
import { suggestionActivityLabels } from "../utils/activityLabels";
import { CardLink, CardTitleLink } from "../Components/CardLink";
import ArtistCredits from "../features/artists/ArtistCredits";
import LazyChunkBoundary from "../Components/LazyChunkBoundary";
import useProfileTabData from "../features/profile/useProfileTabData";
import { buildProfileScopeKey, resolveDisplayedCount } from "../features/profile/profileTabLoader";

const LastfmConnectionPanel = lazy(() => import("../Components/LastfmConnectionPanel.jsx"));
const DiaryCalendar = lazy(() => import("../features/diary/DiaryCalendar"));
const ProfileRankings = lazy(() => import("../features/rankings/ProfileRankings"));
const ProfileStats = lazy(() => import("../features/stats/ProfileStats"));

const tabs = [
  { id: "overview", label: "Overview" },
  { id: "saved", label: "Saved Albums" },
  { id: "reviews", label: "Reviews" },
  { id: "activity", label: "Activity" },
  { id: "diary", label: "Diary" },
  { id: "stats", label: "Stats" },
  { id: "rankings", label: "Rankings" },
  { id: "boards", label: "Boards" },
  { id: "network", label: "Network" },
  { id: "lastfm", label: "Last.fm" },
  { id: "settings", label: "Settings" },
];

const REVIEW_PREVIEW_LIMIT = 2;

const EMPTY_PROFILE = Object.freeze({
  userId: "",
  username: "",
  imageUrl: "",
  bio: "",
  spotifyProfileUrl: "",
  isPrivate: false,
  favoriteAlbums: [],
  listeningNextAlbum: null,
  upNext: [],
  queueCount: 0,
  savedCount: 0,
  boardCount: 0,
  pinnedReview: null,
  pinnedBoard: null,
  followerCount: 0,
  followingCount: 0,
  reviewCount: 0,
  averageRating: null,
  isFollowing: false,
  isCurrentUser: false,
});

function TabErrorState({ title, error, onRetry }) {
  return (
    <div className="async-state async-state-message" role="alert">
      <h3>{title}</h3>
      <p>{error}</p>
      <button className="profile-secondary-button" type="button" onClick={onRetry}>
        Retry
      </button>
    </div>
  );
}

function formatDate(value) {
  if (!value) {
    return "Date unavailable";
  }

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return "Date unavailable";
  }

  return date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function formatMonthYear(value) {
  if (!value) {
    return "Month unavailable";
  }

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return "Month unavailable";
  }

  return date.toLocaleDateString(undefined, {
    month: "long",
    year: "numeric",
  });
}

function ProfileEmptyState({ title, body }) {
  return (
    <div className="profile-empty-state">
      <h3>{title}</h3>
      <p>{body}</p>
    </div>
  );
}

function AlbumCover({ src, title }) {
  if (!src) {
    return <div className="profile-cover-fallback">No cover</div>;
  }

  return <Cover className="profile-cover" src={src} alt={`${title} cover`} />;
}

export function Account() {
  const { getToken, isSignedIn } = useAuth();
  const { user, isLoaded } = useUser();
  const { userId: publicUserId } = useParams();
  const location = useLocation();
  const isPublicProfile = Boolean(publicUserId);
  const requestedTab = location.state?.activeTab;
  const [activeTab, setActiveTab] = useState(requestedTab || "overview");
  const [savedViewMode, setSavedViewMode] = useState("grid");
  const [recentReviewPreviews, setRecentReviewPreviews] = useState([]);
  const [recentPreviewHasMore, setRecentPreviewHasMore] = useState(false);
  const [popularReviewPreviews, setPopularReviewPreviews] = useState([]);
  const [reviewSort, setReviewSort] = useState("recent");
  const [reviewSearch, setReviewSearch] = useState("");
  const reviewSearchInput = useRef(null);
  const [deletingReviewId, setDeletingReviewId] = useState("");
  const [deleteErrors, setDeleteErrors] = useState({});
  const [newBoardTitle, setNewBoardTitle] = useState("");
  const [isCreatingBoard, setIsCreatingBoard] = useState(false);
  const [boardActionError, setBoardActionError] = useState("");
  const [profile, setProfile] = useState(EMPTY_PROFILE);
  const [loadedScopeKey, setLoadedScopeKey] = useState("");
  const [isLoading, setIsLoading] = useState(true);
  const [isFollowSaving, setIsFollowSaving] = useState(false);
  const [likeMessage, setLikeMessage] = useState("");
  const [error, setError] = useState("");
  const publicProfileState = location.state?.profileUser || {};
  const publicProfileUsername = publicProfileState.username || "";
  const publicProfileImageUrl = publicProfileState.imageUrl || "";
  const canManageProfile = !isPublicProfile;
  const profileScopeKey = buildProfileScopeKey({
    isPublicProfile,
    publicUserId,
    isSignedIn,
    viewerId: user?.id || "",
  });
  const profileScopeRef = useRef(profileScopeKey);
  useEffect(() => {
    profileScopeRef.current = profileScopeKey;
  }, [profileScopeKey]);
  const isProfileLoaded = loadedScopeKey === profileScopeKey && !isLoading;
  const isProfileReady = isProfileLoaded && !error;
  const isPrivateProfile = isPublicProfile && isProfileLoaded && profile.isPrivate && !profile.isCurrentUser;
  const availableTabs = useMemo(
    () => tabs.filter((tab) => tab.id !== "settings"
      && (tab.id !== "lastfm" || canManageProfile)
      && (!isPrivateProfile || ["overview", "reviews"].includes(tab.id))),
    [canManageProfile, isPrivateProfile],
  );
  const profilePath = isPublicProfile ? `/profile/${encodeURIComponent(publicUserId)}` : "/profile/me";
  const canLoadProfileSections = isLoaded && isProfileReady && !isPrivateProfile && (isPublicProfile || isSignedIn);

  const activityTab = useProfileTabData({
    scopeKey: profileScopeKey,
    path: `${profilePath}/activity`,
    // Sidebar Activity Log renders alongside Overview and every tab on non-private profiles.
    // On own profile it starts in parallel with /profile/me; on public profiles it waits
    // until privacy is known so private accounts never receive a 403 fan-out.
    enabled: (!isPublicProfile && isLoaded && isSignedIn) || canLoadProfileSections,
    getToken,
    isSignedIn,
    errorMessage: "Could not load activity right now.",
  });
  const savedTab = useProfileTabData({
    scopeKey: profileScopeKey,
    path: `${profilePath}/saved`,
    enabled: canLoadProfileSections && activeTab === "saved",
    getToken,
    isSignedIn,
    errorMessage: "Could not load saved albums right now.",
  });
  const boardsTab = useProfileTabData({
    scopeKey: profileScopeKey,
    path: isPublicProfile ? `${profilePath}/boards` : "/boards",
    enabled: canLoadProfileSections && activeTab === "boards",
    getToken,
    isSignedIn,
    errorMessage: "Could not load boards right now.",
  });
  const networkTab = useProfileTabData({
    scopeKey: profileScopeKey,
    path: "/profile/me/network",
    enabled: canLoadProfileSections && !isPublicProfile && activeTab === "network",
    getToken,
    isSignedIn,
    errorMessage: "Could not load network activity right now.",
  });

  const savedAlbums = savedTab.data;
  const activityItems = activityTab.data;
  const boards = boardsTab.data;
  const networkItems = networkTab.data;

  useEffect(() => {
    let isCurrent = true;
    const controller = new AbortController();

    async function fetchProfileData() {
      // Wait for Clerk so the profile is fetched once, with the right token.
      if (!isLoaded) return;

      if (!isPublicProfile && !isSignedIn) {
        setLoadedScopeKey("");
        setRecentReviewPreviews([]);
        setRecentPreviewHasMore(false);
        setPopularReviewPreviews([]);
        setBoardActionError("");
        setLikeMessage("");
        setProfile(EMPTY_PROFILE);
        setIsLoading(false);
        return;
      }

      try {
        setIsLoading(true);
        setLoadedScopeKey("");
        setError("");
        setBoardActionError("");
        setLikeMessage("");
        setRecentReviewPreviews([]);
        setRecentPreviewHasMore(false);
        setPopularReviewPreviews([]);
        setProfile({
          ...EMPTY_PROFILE,
          userId: publicUserId || "",
          username: publicProfileUsername,
          imageUrl: publicProfileImageUrl,
        });

        const token = isSignedIn ? await getToken() : null;
        if (!isCurrent) return;
        const headers = token ? { Authorization: `Bearer ${token}` } : {};
        const getJson = async (path) => {
          const response = await fetch(`${API_BASE_URL}${path}`, { headers, signal: controller.signal });
          if (!response.ok) throw new Error(`Failed to load ${path}`);
          return response.json();
        };
        // Only the profile itself is required. Overview review previews fall
        // back to empty instead of blanking the whole profile.
        const valueOf = (result, fallback) => {
          if (result.status === "fulfilled") return result.value;
          if (!controller.signal.aborted) console.error(result.reason);
          return fallback;
        };
        const emptyReviews = { reviews: [], nextCursor: null };
        const reviewsPath = isPublicProfile ? `/reviews/review/user/${encodeURIComponent(publicUserId)}` : "/reviews/review/user/";
        const [
          profileResult,
          reviewsResult,
          popularReviewsResult,
        ] = await Promise.allSettled([
          getJson(profilePath),
          getJson(`${reviewsPath}?sort=recent&limit=${REVIEW_PREVIEW_LIMIT}`),
          getJson(`${reviewsPath}?sort=popular&limit=${REVIEW_PREVIEW_LIMIT}`),
        ]);

        if (profileResult.status === "rejected") {
          throw profileResult.reason;
        }

        const profileData = profileResult.value;
        const reviewsData = valueOf(reviewsResult, emptyReviews) || emptyReviews;
        const popularReviewsData = valueOf(popularReviewsResult, emptyReviews) || emptyReviews;

        if (!isCurrent) {
          return;
        }

        setRecentReviewPreviews((Array.isArray(reviewsData.reviews) ? reviewsData.reviews : []).slice(0, REVIEW_PREVIEW_LIMIT));
        setRecentPreviewHasMore(Boolean(reviewsData.nextCursor));
        setPopularReviewPreviews(Array.isArray(popularReviewsData.reviews) ? popularReviewsData.reviews : []);
        setProfile({
          userId: profileData.userId || publicUserId || "",
          username: typeof profileData.username === "string" ? profileData.username : "",
          imageUrl: typeof profileData.imageUrl === "string" ? profileData.imageUrl : "",
          bio: typeof profileData.bio === "string" ? profileData.bio : "",
          spotifyProfileUrl: typeof profileData.spotifyProfileUrl === "string" ? profileData.spotifyProfileUrl : "",
          isPrivate: Boolean(profileData.isPrivate),
          favoriteAlbums: Array.isArray(profileData.favoriteAlbums) ? profileData.favoriteAlbums : [],
          listeningNextAlbum: profileData.listeningNextAlbum || null,
          upNext: Array.isArray(profileData.upNext) ? profileData.upNext : [],
          queueCount: Number(profileData.queueCount) || 0,
          savedCount: typeof profileData.savedCount === "number" && Number.isFinite(profileData.savedCount) ? profileData.savedCount : null,
          boardCount: typeof profileData.boardCount === "number" && Number.isFinite(profileData.boardCount) ? profileData.boardCount : null,
          pinnedReview: profileData.pinnedReview || null,
          pinnedBoard: profileData.pinnedBoard || null,
          followerCount: Number(profileData.followerCount) || 0,
          followingCount: Number(profileData.followingCount) || 0,
          reviewCount: Number(profileData.reviewCount) || 0,
          averageRating: Number.isFinite(profileData.averageRating) ? profileData.averageRating : null,
          isFollowing: Boolean(profileData.isFollowing),
          isCurrentUser: Boolean(profileData.isCurrentUser),
        });
        setLoadedScopeKey(profileScopeKey);
      } catch (profileError) {
        if (!controller.signal.aborted) {
          console.error(profileError);
        }

        if (isCurrent) {
          setLoadedScopeKey("");
          setRecentReviewPreviews([]);
          setRecentPreviewHasMore(false);
          setPopularReviewPreviews([]);
          setProfile({
            ...EMPTY_PROFILE,
            userId: publicUserId || "",
            username: publicProfileUsername,
            imageUrl: publicProfileImageUrl,
          });
          setError(isPublicProfile
            ? "Could not load this profile right now."
            : "Could not load your profile right now.");
        }
      } finally {
        if (isCurrent) {
          setIsLoading(false);
        }
      }
    }

    fetchProfileData();

    return () => {
      isCurrent = false;
      controller.abort();
    };
  }, [getToken, isLoaded, isPublicProfile, isSignedIn, profilePath, profileScopeKey, publicProfileImageUrl, publicProfileUsername, publicUserId]);

  useEffect(() => {
    if (!availableTabs.some((tab) => tab.id === activeTab)) {
      setActiveTab("overview");
    }
  }, [activeTab, availableTabs]);

  useEffect(() => {
    if (requestedTab && availableTabs.some((tab) => tab.id === requestedTab)) {
      setActiveTab(requestedTab);
    }
  }, [availableTabs, requestedTab]);

  const averageRating = profile.reviewCount > 0 && profile.averageRating !== null
    ? profile.averageRating.toFixed(1)
    : "--";

  const sortedSavedAlbums = useMemo(() => (
    [...savedAlbums].sort((first, second) => new Date(second.savedAt) - new Date(first.savedAt))
  ), [savedAlbums]);
  const sortedBoards = useMemo(() => (
    [...boards].sort((first, second) => Number(second.isDefault) - Number(first.isDefault)
      || new Date(second.updatedAt || 0) - new Date(first.updatedAt || 0))
  ), [boards]);
  const latestReviews = recentReviewPreviews;
  const previewPopularReviews = popularReviewPreviews;
  const latestSidebarActivity = useMemo(() => activityItems.slice(0, 4), [activityItems]);
  const favoriteAlbums = profile.favoriteAlbums;
  const profileUserId = profile.userId || publicUserId || user?.id || "";
  const moreReviewsPath = profileUserId
    ? `/profile/${encodeURIComponent(profileUserId)}/reviews`
    : "/viewreviews";
  const reviewListEndpoint = isPublicProfile
    ? `${API_BASE_URL}/reviews/review/user/${encodeURIComponent(publicUserId)}`
    : `${API_BASE_URL}/reviews/review/user/`;
  const socialPath = isPublicProfile && profileUserId
    ? `/profile/${encodeURIComponent(profileUserId)}/network`
    : "/account/network";

  const {
    reviews, setReviews, nextCursor: nextReviewCursor, isLoading: isLoadingReviews,
    error: reviewError, loadMore: loadMoreReviews, retry: retryReviews,
  } = useProfileReviews({
    endpoint: reviewListEndpoint, viewerId: user?.id || "", getToken, isSignedIn,
    enabled: activeTab === "reviews" && isLoaded && isProfileReady && (isPublicProfile || isSignedIn),
    sort: reviewSort, query: reviewSearch,
  });

  async function removeReview(reviewId) {
    if (deletingReviewId) return false;
    setDeletingReviewId(reviewId);
    setDeleteErrors((current) => ({ ...current, [reviewId]: "" }));
    try {
      const token = await getToken();
      const response = await fetch(`${API_BASE_URL}/reviews/review/user/${reviewId}`, { method: "DELETE", headers: { Authorization: `Bearer ${token}` } });
      if (!response.ok) throw new Error(await getApiErrorMessage(response, "Failed to delete review"));
      const withoutReview = (currentReviews) => currentReviews.filter((review) => review.reviewId !== reviewId);
      const deletedRating = Number([...reviews, ...recentReviewPreviews, ...popularReviewPreviews]
        .find((review) => review.reviewId === reviewId)?.rating);
      setProfile((currentProfile) => {
        const reviewCount = Math.max(0, currentProfile.reviewCount - 1);
        const canAdjustAverage = reviewCount > 0 && currentProfile.averageRating !== null && Number.isFinite(deletedRating);
        return {
          ...currentProfile,
          reviewCount,
          averageRating: canAdjustAverage
            ? (currentProfile.averageRating * currentProfile.reviewCount - deletedRating) / reviewCount
            : reviewCount > 0 ? currentProfile.averageRating : null,
        };
      });
      setReviews(withoutReview);
      setRecentReviewPreviews(withoutReview);
      setPopularReviewPreviews(withoutReview);
      return true;
    } catch (reviewError) {
      setDeleteErrors((current) => ({ ...current, [reviewId]: reviewError.message || "Could not delete that review." }));
      return false;
    } finally {
      setDeletingReviewId("");
    }
  }

  function updateReviewLikeState(reviewId, nextState, expectedScope = profileScopeRef.current) {
    if (profileScopeRef.current !== expectedScope) return;
    const update = (currentReviews) => currentReviews.map((review) => review.reviewId === reviewId ? { ...review, ...nextState } : review);
    setReviews(update);
    setRecentReviewPreviews(update);
    setPopularReviewPreviews(update);
    activityTab.setData((currentItems) => (
      currentItems.map((activity) => (
        activity.type === "review" && activity.reviewId === reviewId ? { ...activity, ...nextState } : activity
      ))
    ), expectedScope);
    networkTab.setData((currentItems) => (
      currentItems.map((activity) => (
        activity.type === "review" && activity.reviewId === reviewId ? { ...activity, ...nextState } : activity
      ))
    ), expectedScope);
  }

  async function toggleReviewLike(review) {
    if (!isSignedIn) {
      setLikeMessage("Sign in to like reviews.");
      return;
    }

    const reviewId = review.reviewId;

    if (!reviewId) {
      return;
    }

    const scopeAtStart = profileScopeRef.current;
    const nextLiked = !review.likedByViewer;
    const previousLikeCount = Number(review.likeCount) || 0;
    const nextLikeCount = Math.max(0, previousLikeCount + (nextLiked ? 1 : -1));

    setLikeMessage("");
    updateReviewLikeState(reviewId, {
      likedByViewer: nextLiked,
      likeCount: nextLikeCount,
    }, scopeAtStart);

    try {
      const token = await getToken();
      const response = await fetch(`${API_BASE_URL}/likes/review/${reviewId}`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ liked: nextLiked }),
      });

      if (!response.ok) {
        throw new Error(await getApiErrorMessage(response, "Failed to update review like"));
      }

      const data = await response.json();
      updateReviewLikeState(reviewId, {
        likedByViewer: Boolean(data.likedByViewer),
        likeCount: Number(data.likeCount) || 0,
      }, scopeAtStart);
    } catch (likeError) {
      console.error(likeError);
      updateReviewLikeState(reviewId, {
        likedByViewer: Boolean(review.likedByViewer),
        likeCount: previousLikeCount,
      }, scopeAtStart);
      if (profileScopeRef.current === scopeAtStart) {
        setLikeMessage(likeError.message || "Could not update that like.");
      }
    }
  }

  async function createBoard(event) {
    event.preventDefault();

    const title = newBoardTitle.trim();

    if (!title || isCreatingBoard || isPublicProfile || boardsTab.status !== "ready") {
      return;
    }

    const scopeAtStart = profileScopeRef.current;

    try {
      setIsCreatingBoard(true);
      setBoardActionError("");

      const token = await getToken();
      const response = await fetch(`${API_BASE_URL}/boards`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ title }),
      });

      if (!response.ok) {
        throw new Error(await getApiErrorMessage(response, "Failed to create board"));
      }

      const board = await response.json();
      if (profileScopeRef.current !== scopeAtStart) return;
      boardsTab.setData((currentBoards) => [board, ...currentBoards], scopeAtStart);
      setProfile((currentProfile) => ({
        ...currentProfile,
        boardCount: Math.max(0, Number(currentProfile.boardCount) || 0) + 1,
      }));
      setNewBoardTitle("");
    } catch (boardError) {
      console.error(boardError);
      if (profileScopeRef.current === scopeAtStart) {
        setBoardActionError(boardError.message || "Could not create that board.");
      }
    } finally {
      setIsCreatingBoard(false);
    }
  }

  async function updateFollowState(nextFollowing) {
    if (!profile.userId || isFollowSaving) {
      return;
    }

    const scopeAtStart = profileScopeRef.current;

    try {
      setIsFollowSaving(true);
      setError("");

      const token = await getToken();
      const response = await fetch(
        `${API_BASE_URL}/profile/${encodeURIComponent(profile.userId)}/follow`,
        {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ following: nextFollowing }),
        },
      );

      if (!response.ok) {
        throw new Error("Failed to update follow status");
      }

      const data = await response.json();
      if (profileScopeRef.current !== scopeAtStart) return;

      setProfile((currentProfile) => ({
        ...currentProfile,
        followerCount: Number(data.followerCount) || 0,
        followingCount: Number(data.followingCount) || 0,
        isFollowing: Boolean(data.isFollowing),
        isCurrentUser: Boolean(data.isCurrentUser),
      }));
    } catch (followError) {
      console.error(followError);
      if (profileScopeRef.current === scopeAtStart) {
        setError("Could not update follow status right now.");
      }
    } finally {
      setIsFollowSaving(false);
    }
  }

  const displayName = isPublicProfile
    ? profile.username || publicProfileUsername || profile.userId || "rescened user"
    : user?.username || user?.fullName || user?.primaryEmailAddress?.emailAddress || "Your profile";
  const profileImageUrl = isPublicProfile ? profile.imageUrl || publicProfileImageUrl : user?.imageUrl;
  const showFollowButton = isPublicProfile && !profile.isCurrentUser && (!isSignedIn || !isLoading);
  const profileHandle = displayName;
  const hasSpotifyProfile = Boolean(profile.spotifyProfileUrl);
  const savedCount = resolveDisplayedCount({
    tabStatus: savedTab.status,
    itemsLength: savedAlbums.length,
    profileCount: profile.savedCount,
  });
  const boardCount = resolveDisplayedCount({
    tabStatus: boardsTab.status,
    itemsLength: boards.length,
    profileCount: profile.boardCount,
  });
  const sidebarFacts = [
    { label: "Albums", value: savedCount ?? "—" },
    { label: "Boards", value: boardCount ?? "—" },
    { label: "Reviews", value: profile.reviewCount },
    { label: "Avg. Rating", value: averageRating },
    { label: "Followers", value: profile.followerCount },
    { label: "Following", value: profile.followingCount },
  ];

  const syncQueueSummary = useCallback((queue) => {
    setProfile((current) => ({
      ...current,
      listeningNextAlbum: queue.albums[0] || null,
      upNext: queue.albums.slice(0, 3),
      queueCount: queue.count,
    }));
  }, []);

  function renderOverview() {
    const pinnedBoardPath = profile.pinnedBoard?.boardId
      ? isPublicProfile
        ? `/profile/${encodeURIComponent(profileUserId)}/boards/${profile.pinnedBoard.boardId}`
        : `/boards/${profile.pinnedBoard.boardId}`
      : "";

    return (
      <div className="profile-overview-grid">
        <section className="profile-panel profile-wide-panel">
          <div className="profile-section-header">
            <h2>Profile Pins</h2>
          </div>
          <div className="profile-pin-grid">
            {profile.listeningNextAlbum ? (
              <CardLink className="profile-pin-card profile-listening-next-card">
                <AlbumCover src={profile.listeningNextAlbum.cover} title={profile.listeningNextAlbum.title} />
                <div>
                  <span>Up Next{profile.queueCount > 1 ? ` · 1 of ${profile.queueCount}` : ""}</span>
                  <h3><CardTitleLink to={`/album/${profile.listeningNextAlbum.albumId}`}>{profile.listeningNextAlbum.title || "Untitled album"}</CardTitleLink></h3>
                  <p><ArtistCredits album={profile.listeningNextAlbum} fallback="Artist unknown" /></p>
                </div>
              </CardLink>
            ) : (
              <div className="profile-pin-card profile-pin-empty">
                <span>Up Next</span>
                <h3>No album queued</h3>
                <p>{canManageProfile ? "Add albums to your queue from any album page." : "This listener has not queued anything yet."}</p>
              </div>
            )}

            {profile.pinnedReview ? (
              <Link className="profile-pin-card" to={`/album/${profile.pinnedReview.albumId}`}>
                <AlbumCover src={profile.pinnedReview.album?.cover} title={profile.pinnedReview.album?.title || "Album"} />
                <div>
                  <span>Pinned Review</span>
                  <h3>{profile.pinnedReview.album?.title || "Untitled album"}</h3>
                  <p>{profile.pinnedReview.reviewText || `${profile.pinnedReview.rating}/5`}</p>
                </div>
              </Link>
            ) : (
              <div className="profile-pin-card profile-pin-empty">
                <span>Pinned Review</span>
                <h3>No review pinned</h3>
                <p>{canManageProfile ? "Pin one of your reviews from edit profile." : "This listener has not pinned a review yet."}</p>
              </div>
            )}

            {profile.pinnedBoard ? (
              <Link className="profile-pin-card" to={pinnedBoardPath}>
                <BoardPreview albums={profile.pinnedBoard.previewAlbums || []} />
                <div>
                  <span>Pinned Board</span>
                  <h3>{profile.pinnedBoard.title || "Untitled board"}</h3>
                  <p>{profile.pinnedBoard.itemCount || 0} album{profile.pinnedBoard.itemCount === 1 ? "" : "s"} · {profile.pinnedBoard.listenCount || 0} listen{profile.pinnedBoard.listenCount === 1 ? "" : "s"}{profile.pinnedBoard.displayStyle === "ranked" ? " · Ranked list" : ""}</p>
                </div>
              </Link>
            ) : (
              <div className="profile-pin-card profile-pin-empty">
                <span>Pinned Board</span>
                <h3>No board pinned</h3>
                <p>{canManageProfile ? "Pin one of your boards from edit profile." : "This listener has not pinned a board yet."}</p>
              </div>
            )}
          </div>
        </section>

        {(canManageProfile || profile.queueCount > 0) && (
          <section className="profile-panel profile-wide-panel" id="up-next">
            <div className="profile-section-header">
              <h2>{canManageProfile ? "Your Queue" : "Up Next"}</h2>
            </div>
            {canManageProfile
              ? <ListenQueueEditor onQueueChange={syncQueueSummary} />
              : <UpNextList key={profileUserId} userId={profileUserId} preview={profile.upNext} count={profile.queueCount} />}
          </section>
        )}

        <section className="profile-panel profile-wide-panel">
          <div className="profile-section-header">
            <h2>Favorite Albums</h2>
          </div>

          {favoriteAlbums.length === 0 ? (
            <ProfileEmptyState
              title="No favorites chosen"
              body={canManageProfile
                ? "Choose up to five favorite albums from edit profile."
                : "Favorite albums will show up here once this listener chooses them."}
            />
          ) : (
            <div className="profile-favorites-grid">
              {favoriteAlbums.map((album) => (
                <CardLink
                  className="profile-favorite-card"
                  key={album.albumId}
                >
                  <AlbumCover src={album.cover} title={album.title} />
                  <h3><CardTitleLink to={`/album/${album.albumId}`}>{album.title || "Untitled album"}</CardTitleLink></h3>
                  <p><ArtistCredits album={album} fallback="Artist unknown" /></p>
                </CardLink>
              ))}
            </div>
          )}
        </section>

        <section className="profile-panel">
          <div className="profile-section-header">
            <h2>Recent Reviews</h2>
            {recentPreviewHasMore && (
              <Link
                className="profile-more-link"
                to={moreReviewsPath}
                state={{ profileUser: publicProfileState }}
              >
                More
              </Link>
            )}
          </div>

          {latestReviews.length === 0 ? (
            <ProfileEmptyState
              title="No reviews yet"
              body={canManageProfile
                ? "Reviews you write will appear here."
                : "Reviews are not available on this profile yet."}
            />
          ) : (
            <div className="profile-review-list">
              {latestReviews.map((review) => (
                <ProfileReviewCard
                  key={review.reviewId}
                  review={review}
                  likeMessage={likeMessage}
                  onToggleLike={toggleReviewLike}
                />
              ))}
            </div>
          )}
        </section>

        <section className="profile-panel">
          <div className="profile-section-header">
            <h2>Popular Reviews</h2>
          </div>

          {previewPopularReviews.length === 0 ? (
            <ProfileEmptyState
              title="No popular reviews yet"
              body="Liked reviews will appear here once listeners engage with them."
            />
          ) : (
            <div className="profile-review-list">
              {previewPopularReviews.map((review) => (
                <ProfileReviewCard
                  key={review.reviewId}
                  review={review}
                  likeMessage={likeMessage}
                  onToggleLike={toggleReviewLike}
                />
              ))}
            </div>
          )}
        </section>
      </div>
    );
  }

  function renderSavedAlbums() {
    if (savedTab.isLoading) {
      return (
        <AsyncState
          isLoading
          loadingVariant="grid"
          loadingMessage="Loading saved albums..."
        />
      );
    }

    if (savedTab.error) {
      return (
        <TabErrorState
          title="Saved albums unavailable"
          error={savedTab.error}
          onRetry={savedTab.retry}
        />
      );
    }

    if (savedAlbums.length === 0) {
      return (
        <ProfileEmptyState
          title="No saved albums"
          body={canManageProfile
            ? "Save albums from their detail pages and they will collect here."
            : "Saved albums are not available for this profile yet."}
        />
      );
    }

    return (
      <section className="profile-saved-section">
        <div className="profile-saved-toolbar">
          <div>
            <h2>Saved Albums</h2>
            <p>{sortedSavedAlbums.length} albums on this shelf</p>
          </div>
          <div className="profile-view-toggle" aria-label="Saved albums view">
            <button
              className={savedViewMode === "grid" ? "profile-view-toggle-active" : ""}
              type="button"
              onClick={() => setSavedViewMode("grid")}
            >
              Grid
            </button>
            <button
              className={savedViewMode === "list" ? "profile-view-toggle-active" : ""}
              type="button"
              onClick={() => setSavedViewMode("list")}
            >
              List
            </button>
          </div>
        </div>

        {savedViewMode === "grid" ? (
          <div className="profile-album-grid">
            {sortedSavedAlbums.map((album) => (
              <article className="profile-album-card" key={album.albumId}>
                <CardLink className="profile-album-card-link">
                  <AlbumCover src={album.cover} title={album.title} />
                  <h3><CardTitleLink to={`/album/${album.albumId}`}>{album.title || "Untitled album"}</CardTitleLink></h3>
                  <p><ArtistCredits album={album} fallback="Artist unknown" /></p>
                  <span>Saved {formatMonthYear(album.savedAt)}</span>
                </CardLink>
              </article>
            ))}
          </div>
        ) : (
          <div className="profile-saved-list">
            {sortedSavedAlbums.map((album) => (
              <article className="profile-saved-row" key={album.albumId}>
                <CardLink className="profile-saved-album">
                  <AlbumCover src={album.cover} title={album.title} />
                  <div>
                    <h3><CardTitleLink to={`/album/${album.albumId}`}>{album.title || "Untitled album"}</CardTitleLink></h3>
                    <p><ArtistCredits album={album} fallback="Artist unknown" /></p>
                  </div>
                </CardLink>
                <div className="profile-saved-date">
                  <span>Saved</span>
                  <strong>{formatMonthYear(album.savedAt)}</strong>
                </div>
              </article>
            ))}
          </div>
        )}
      </section>
    );
  }

  function renderActivityFeed(items, emptyState) {
    if (items.length === 0) {
      return (
        <ProfileEmptyState
          title={emptyState.title}
          body={emptyState.body}
        />
      );
    }

    return (
      <div className="profile-activity-list">
        {items.map((activity) => {
          const actor = activity.actor || {};
          const album = activity.album || {};
          const targetUser = activity.targetUser || {};
          const reviewAuthor = activity.reviewAuthor || {};
          const isComment = activity.type === "review_comment" || activity.type === "comment_reply";
          const commentPath = `/review/${activity.reviewId}#comment-${activity.commentId}`;
          const actorName = actor.username || "rescened user";
          const actionLabelByType = {
            saved_album: "Saved",
            listen: activity.source === "automatic" ? "Listened · Automatic" : "Listened",
            review: "Reviewed",
            liked_album: "Liked",
            liked_review: "Liked",
            follow: "Followed",
            ranked_album: "Ranked",
            review_comment: "Commented",
            comment_reply: "Replied",
          };
          const actionTextByType = {
            saved_album: "saved",
            listen: "listened to",
            review: "reviewed",
            liked_album: "liked",
            liked_review: "liked a review of",
            follow: "followed",
            ranked_album: "ranked the tracks on",
            review_comment: "commented on",
            comment_reply: "replied on",
          };
          const actionLabel = suggestionActivityLabels(activity)?.label || actionLabelByType[activity.type] || "Activity";
          const actionText = suggestionActivityLabels(activity)?.action || actionTextByType[activity.type] || "updated";
          const actorState = {
            profileUser: {
              username: actorName,
              imageUrl: actor.imageUrl || "",
            },
          };
          const targetUserName = targetUser.username || targetUser.userId || "rescened user";
          const targetUserState = {
            profileUser: {
              username: targetUserName,
              imageUrl: targetUser.imageUrl || "",
            },
          };
          const reviewAuthorName = reviewAuthor.username || reviewAuthor.userId || "rescened user";

          return (
            <article className={`profile-activity-item${activity.type === "listen" ? " profile-activity-item--listen" : ""}`} key={activity.id}>
              {activity.type === "follow" ? (
                targetUser.imageUrl ? (
                  <img className="profile-cover" src={targetUser.imageUrl} alt={`${targetUserName} avatar`} />
                ) : (
                  <div className="profile-cover-fallback">Profile</div>
                )
              ) : (
                <AlbumCover src={album.cover} title={album.title || "Album"} />
              )}
              <div>
                <span className={activity.type === "listen" ? "profile-listen-badge" : undefined}>{activity.type === "listen" && <span aria-hidden="true">♫ </span>}{actionLabel}</span>
                {activity.type === "follow" ? (
                  <h3>
                    <Link to={`/profile/${actor.userId}`} state={actorState}>
                      {actorName}
                    </Link>
                    {` ${actionText} `}
                    <Link to={`/profile/${targetUser.userId}`} state={targetUserState}>
                      {targetUserName}
                    </Link>
                  </h3>
                ) : (
                  <h3>
                    <Link to={`/profile/${actor.userId}`} state={actorState}>
                      {actorName}
                    </Link>
                    {` ${actionText} `}
                    <Link to={isComment ? commentPath : `/album/${album.albumId}`}>
                      {isComment ? `${reviewAuthorName}’s review of ` : ""}{album.title || "Untitled album"}
                    </Link>
                  </h3>
                )}
                {activity.type === "liked_review" && (
                  <p>Reviewed by {reviewAuthorName}</p>
                )}
                {activity.type !== "follow" && activity.type !== "liked_review" && (
                  <p><ArtistCredits album={album} fallback="Artist unknown" /></p>
                )}
                {activity.type === "listen" && activity.listenedOn && (
                  <p className="profile-listen-date">
                    Listened on <time dateTime={activity.listenedOn}>{formatDate(`${activity.listenedOn}T12:00:00`)}</time>
                  </p>
                )}
                {activity.type === "ranked_album" && activity.topTracks?.length > 0 && (
                  <ol className="profile-activity-ranking">
                    {activity.topTracks.map((track) => (
                      <li key={track.trackId}><span>{track.position}</span>{track.title || "Untitled Track"}</li>
                    ))}
                  </ol>
                )}
                {isComment && <p className="profile-review-copy"><Link to={commentPath}>{activity.excerpt}</Link></p>}
                {activity.reviewText && <p className="profile-review-copy">{activity.reviewText}</p>}
                {activity.type === "review" && (
                  <div className="review-card-actions">
                    <LikeButton
                      liked={Boolean(activity.likedByViewer)}
                      count={activity.likeCount}
                      label="review"
                      message={likeMessage}
                      onToggle={() => toggleReviewLike(activity)}
                    />
                    <CommentCountLink reviewId={activity.reviewId} count={activity.commentCount} />
                  </div>
                )}
              </div>
              <div className="profile-activity-meta">
                {activity.rating && <strong>{activity.rating}/5</strong>}
                <time dateTime={activity.createdAt}>{activity.type === "listen" ? "Logged " : ""}{formatDate(activity.createdAt)}</time>
                {activity.type === "review" && <EditedTag editedAt={activity.editedAt} />}
              </div>
            </article>
          );
        })}
      </div>
    );
  }

  function renderActivity() {
    if (activityTab.isLoading) {
      return (
        <AsyncState
          isLoading
          loadingVariant="list"
          loadingMessage="Loading activity..."
        />
      );
    }

    if (activityTab.error) {
      return (
        <TabErrorState
          title="Activity unavailable"
          error={activityTab.error}
          onRetry={activityTab.retry}
        />
      );
    }

    return renderActivityFeed(activityItems, {
      title: "No activity yet",
      body: canManageProfile
        ? "Listens, reviews, saved albums, and approved suggestions will show up here."
        : "This listener has no public activity yet.",
    });
  }

  function renderBoards() {
    return (
      <section className="profile-saved-section">
        <div className="profile-saved-toolbar">
          <div>
            <h2>Boards</h2>
            <p>
              {boardCount === null ? "Boards" : `${boardCount} board${boardCount === 1 ? "" : "s"}`}
              {canManageProfile ? " in your library" : " on this profile"}
            </p>
          </div>
          {canManageProfile && (
            <form className="board-create-form profile-board-create" onSubmit={createBoard}>
              <input
                value={newBoardTitle}
                onChange={(event) => setNewBoardTitle(event.target.value)}
                placeholder="New board name"
                maxLength={80}
              />
              <button
                type="submit"
                disabled={!newBoardTitle.trim() || isCreatingBoard || boardsTab.status !== "ready"}
              >
                Create
              </button>
            </form>
          )}
        </div>

        {boardActionError && (
          <p className="review-edit-error" role="alert">{boardActionError}</p>
        )}

        {boardsTab.isLoading ? (
          <AsyncState
            isLoading
            loadingVariant="grid"
            loadingMessage="Loading boards..."
          />
        ) : boardsTab.error ? (
          <TabErrorState
            title="Boards unavailable"
            error={boardsTab.error}
            onRetry={boardsTab.retry}
          />
        ) : sortedBoards.length === 0 ? (
          <ProfileEmptyState
            title="No boards yet"
            body={canManageProfile
              ? "Create boards to group albums from their detail pages."
              : "This listener has not created any boards yet."}
          />
        ) : (
          <div className="boards-grid profile-boards-grid">
            {sortedBoards.map((board) => {
              const boardPath = isPublicProfile
                ? `/profile/${encodeURIComponent(profileUserId)}/boards/${board.boardId}`
                : `/boards/${board.boardId}`;

              return (
                <Link className="board-card" key={board.boardId} to={boardPath}>
                  <BoardPreview albums={board.previewAlbums || []} />
                  <h2>{board.title}</h2>
                  {board.description && <p className="board-card-description">{board.description}</p>}
                  <p>
                    {board.itemCount} album{board.itemCount === 1 ? "" : "s"} · {board.listenCount || 0} listen{board.listenCount === 1 ? "" : "s"}
                    {board.displayStyle === "ranked" ? " · Ranked list" : ""}
                    {board.isDefault ? " · Default" : ""}
                  </p>
                </Link>
              );
            })}
          </div>
        )}
      </section>
    );
  }

  function renderNetwork() {
    if (isPublicProfile) {
      return (
        <ProfileEmptyState
          title="Network is private"
          body="Following activity is only available from your own profile."
        />
      );
    }

    if (networkTab.isLoading) {
      return (
        <AsyncState
          isLoading
          loadingVariant="list"
          loadingMessage="Loading network activity..."
        />
      );
    }

    if (networkTab.error) {
      return (
        <TabErrorState
          title="Network activity unavailable"
          error={networkTab.error}
          onRetry={networkTab.retry}
        />
      );
    }

    return renderActivityFeed(networkItems, {
      title: "No network activity yet",
      body: "Follow listeners to see their latest listens, reviews, and approved suggestions here.",
    });
  }

  function renderReviews() {
    const renderReviewCard = (review) => (
      <article className="profile-review-card" key={review.reviewId}>
        <CardLink className="profile-review-album">
          <AlbumCover src={review.cover} title={review.title} />
          <div>
            <h3><CardTitleLink to={`/album/${review.albumId}`}>{review.title || "Untitled album"}</CardTitleLink></h3>
            <p><ArtistCredits album={review.album} fallback="Artist unknown" /></p>
          </div>
        </CardLink>
        <div className="profile-review-meta">
          <span>{review.rating}/5</span>
          <time>{formatDate(review.date)}</time>
          <EditedTag editedAt={review.editedAt} />
        </div>
        <p className="profile-review-copy">{review.reviewText}</p>
        <div className="review-card-actions">
          <LikeButton
            liked={Boolean(review.likedByViewer)}
            count={review.likeCount}
            label="review"
            message={likeMessage}
            onToggle={() => toggleReviewLike(review)}
          />
          <CommentCountLink reviewId={review.reviewId} count={review.commentCount} />
        </div>
        {canManageProfile && (
          <button
            className="profile-secondary-button"
            type="button"
            onClick={() => removeReview(review.reviewId)}
            disabled={deletingReviewId === review.reviewId}
          >
            {deletingReviewId === review.reviewId ? "Deleting..." : "Delete Review"}
          </button>
        )}
        {deleteErrors[review.reviewId] && <p className="review-edit-error" role="alert">{deleteErrors[review.reviewId]}</p>}
      </article>
    );

    return (
      <div className="profile-review-tab">
        <section className="profile-panel">
          <div className="profile-section-header">
            <h2>{REVIEW_SORTS[reviewSort].heading}</h2>
            <select aria-label="Review order" value={reviewSort} onChange={(event) => setReviewSort(event.target.value)}>
              {REVIEW_SORT_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
            </select>
          </div>
          <div className="profile-review-search">
            <label htmlFor="profile-review-search">Search reviews by album or artist</label>
            <div className="profile-review-search-controls">
              <input ref={reviewSearchInput} id="profile-review-search" type="search" value={reviewSearch}
                placeholder="Album title or artist name" maxLength={MAX_REVIEW_SEARCH_LENGTH}
                aria-controls="profile-review-results" autoComplete="off"
                onChange={(event) => setReviewSearch(event.target.value)} />
              {reviewSearch && <button className="profile-secondary-button" type="button" onClick={() => { setReviewSearch(""); reviewSearchInput.current?.focus(); }}>Clear search</button>}
            </div>
          </div>
          <div id="profile-review-results" aria-busy={isLoadingReviews}>
            <p className="profile-review-status" role="status">
              {isLoadingReviews ? "Loading reviews…" : reviewError ? "" : reviews.length
                ? `${reviews.length}${nextReviewCursor ? "+" : ""} ${normalizeReviewSearch(reviewSearch) ? "matching " : ""}review${reviews.length === 1 ? "" : "s"}`
                : normalizeReviewSearch(reviewSearch) ? "No matching reviews. Try another album or artist." : "No reviews yet."}
            </p>
            {reviewError && <div role="alert" className="review-edit-error"><p>{reviewError}</p><button className="profile-secondary-button" type="button" onClick={retryReviews}>Retry reviews</button></div>}
            <div className="profile-review-list">{reviews.map(renderReviewCard)}</div>
            {nextReviewCursor && <button className="profile-more-link" type="button" onClick={loadMoreReviews} disabled={isLoadingReviews}>{isLoadingReviews ? "Loading..." : "Load more reviews"}</button>}
            {!isLoadingReviews && !reviewError && reviews.length > 0 && !nextReviewCursor && <p className="edit-profile-current-value">You’re all caught up.</p>}
          </div>
        </section>
      </div>
    );
  }

  function renderActiveTab() {
    if (isLoading || (isLoaded && (isPublicProfile || isSignedIn) && !error && !isProfileReady)) {
      return (
        <AsyncState
          isLoading
          loadingVariant="profile"
          loadingMessage={canManageProfile
            ? "Pulling together your saved albums and reviews."
            : "Pulling together this listener's profile."}
        />
      );
    }

    if (error) {
      return <AsyncState error={error} errorTitle="Profile unavailable" />;
    }

    if (isPrivateProfile && !["overview", "reviews"].includes(activeTab)) {
      return (
        <ProfileEmptyState
          title={`${displayName} account is private`}
          body="This listener is keeping their saved albums, favorites, activity, boards, and network private."
        />
      );
    }

    if (activeTab === "overview") {
      return renderOverview();
    }

    if (activeTab === "saved") {
      return renderSavedAlbums();
    }

    if (activeTab === "reviews") {
      return renderReviews();
    }

    if (activeTab === "activity") {
      return renderActivity();
    }

    if (activeTab === "diary") {
      return (
        <LazyChunkBoundary key={`diary:${profileUserId}`} fallback={<AsyncState isLoading loadingMessage="Loading diary..." />}>
          <DiaryCalendar key={profileUserId} userId={isPublicProfile ? profileUserId : ""} />
        </LazyChunkBoundary>
      );
    }

    if (activeTab === "stats") {
      return (
        <LazyChunkBoundary key={`stats:${profileUserId}`} fallback={<AsyncState isLoading loadingMessage="Loading stats..." />}>
          <ProfileStats key={profileUserId} userId={profileUserId} isOwner={canManageProfile} />
        </LazyChunkBoundary>
      );
    }

    if (activeTab === "rankings") {
      return (
        <LazyChunkBoundary key={`rankings:${profileUserId}`} fallback={<AsyncState isLoading loadingMessage="Loading rankings..." />}>
          <ProfileRankings key={profileUserId} userId={profileUserId} isOwner={canManageProfile} />
        </LazyChunkBoundary>
      );
    }

    if (activeTab === "boards") {
      return renderBoards();
    }

    if (activeTab === "network") {
      return renderNetwork();
    }

    // Last.fm connection and listen sessions are owner-only; the tab is not
    // offered on public profiles.
    if (activeTab === "lastfm" && canManageProfile) {
      return (
        <LazyChunkBoundary key="lastfm" fallback={<AsyncState isLoading loadingMessage="Loading Last.fm..." />}>
          <LastfmConnectionPanel />
        </LazyChunkBoundary>
      );
    }

    return (
      <div className="profile-settings-panel">
        <UserProfile />
      </div>
    );
  }

  if (!isPublicProfile && !isSignedIn) {
    return <RedirectToSignIn />;
  }

  function renderProfileAction(className = "profile-follow-button") {
    if (!showFollowButton) {
      return null;
    }

    if (isSignedIn) {
      return (
        <button
          className={className}
          type="button"
          disabled={isFollowSaving || isLoading}
          onClick={() => updateFollowState(!profile.isFollowing)}
        >
          {isFollowSaving ? "Saving..." : profile.isFollowing ? "Following" : "Follow"}
        </button>
      );
    }

    return (
      <SignInButton mode="modal">
        <button className={className} type="button">
          Follow
        </button>
      </SignInButton>
    );
  }

  return (
    <>
      <section className="profile-page">
        <div className="profile-layout">
          <main className="profile-main">
            <header className="profile-hero">
              <div className="profile-identity">
                {isLoaded && profileImageUrl ? (
                  <img className="profile-avatar" src={profileImageUrl} alt={`${displayName} avatar`} />
                ) : (
                  <div className="profile-avatar profile-avatar-fallback">
                    {displayName.charAt(0).toUpperCase()}
                  </div>
                )}

                <div>
                  <div className="profile-name-row">
                    <h1>{displayName}</h1>
                    {renderProfileAction()}
                  </div>
                  {profile.bio && <p className="profile-bio">{profile.bio}</p>}
                  {hasSpotifyProfile && (
                    <a
                      className="profile-spotify-inline"
                      href={profile.spotifyProfileUrl}
                      target="_blank"
                      rel="noreferrer"
                    >
                      Spotify
                    </a>
                  )}
                </div>
              </div>

              <div className="profile-hero-links" aria-label="Profile links">
                {isPrivateProfile ? (
                  <>
                    <button type="button" onClick={() => setActiveTab("reviews")}>
                      <span>Reviews</span>
                      <strong>{profile.reviewCount}</strong>
                    </button>
                    <div className="profile-hero-stat">
                      <span>Followers</span>
                      <strong>{profile.followerCount}</strong>
                    </div>
                    <div className="profile-hero-stat">
                      <span>Following</span>
                      <strong>{profile.followingCount}</strong>
                    </div>
                  </>
                ) : (
                  <>
                    <button type="button" onClick={() => setActiveTab("saved")}>
                      <span>Albums</span>
                      <strong>{savedCount ?? "—"}</strong>
                    </button>
                    <button type="button" onClick={() => setActiveTab("reviews")}>
                      <span>Reviews</span>
                      <strong>{profile.reviewCount}</strong>
                    </button>
                    <Link
                      to={`${socialPath}?tab=followers`}
                      state={{ profileUser: publicProfileState, activeTab: "followers" }}
                    >
                      <span>Followers</span>
                      <strong>{profile.followerCount}</strong>
                    </Link>
                    <Link
                      to={`${socialPath}?tab=following`}
                      state={{ profileUser: publicProfileState, activeTab: "following" }}
                    >
                      <span>Following</span>
                      <strong>{profile.followingCount}</strong>
                    </Link>
                  </>
                )}
              </div>
              {(canManageProfile || !isPrivateProfile) && profileUserId && (
                <div className="profile-hero-actions">
                  {canManageProfile && <Link className="profile-edit-link" to="/account/edit">Edit Profile</Link>}
                  <ShareButton
                    className="profile-share-button"
                    path={`/profile/${encodeURIComponent(profileUserId)}`}
                    title={`${displayName} on Rescened`}
                    label="Share profile"
                  />
                </div>
              )}
            </header>

            <nav className="profile-tabs" aria-label="Profile sections">
              {availableTabs.map((tab) => (
                <button
                  className={activeTab === tab.id ? "profile-tab profile-tab-active" : "profile-tab"}
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveTab(tab.id)}
                >
                  {tab.label}
                </button>
              ))}
            </nav>

            <div className="profile-tab-panel">
              {renderActiveTab()}
            </div>
          </main>

          {!isPrivateProfile && (
          <aside className="profile-sidebar" aria-label="Profile details">
            <div className="profile-sidebar-card">
              <div className="profile-sidebar-banner" />
              <div className="profile-sidebar-body">
                <div className="profile-sidebar-heading">
                  {isLoaded && profileImageUrl ? (
                    <img className="profile-sidebar-avatar" src={profileImageUrl} alt={`${displayName} avatar`} />
                  ) : (
                    <div className="profile-sidebar-avatar profile-avatar-fallback">
                      {displayName.charAt(0).toUpperCase()}
                    </div>
                  )}
                  <div>
                    <h2>{displayName}</h2>
                    <p>{profileHandle}</p>
                  </div>
                </div>

                {profile.bio ? (
                  <p className="profile-sidebar-bio">{profile.bio}</p>
                ) : (
                  <p className="profile-sidebar-bio">
                    {canManageProfile
                      ? "Add a bio from edit profile to introduce your listening shelf."
                      : "This listener has not added a bio yet."}
                  </p>
                )}

                <dl className="profile-sidebar-facts">
                  {sidebarFacts.map((fact) => (
                    <div key={fact.label}>
                      <dt>{fact.label}</dt>
                      <dd>{fact.value}</dd>
                    </div>
                  ))}
                </dl>

                <div className="profile-sidebar-section">
                  <h3>Activity Log</h3>
                  {(!error && ((!isProfileReady && isPublicProfile) || activityTab.isLoading)) ? (
                    <p role="status">Loading activity…</p>
                  ) : activityTab.error ? (
                    <div role="alert">
                      <p>{activityTab.error}</p>
                      <button className="profile-secondary-button" type="button" onClick={activityTab.retry}>
                        Retry
                      </button>
                    </div>
                  ) : latestSidebarActivity.length === 0 ? (
                    <p>No activity logged yet.</p>
                  ) : (
                    <div className="profile-sidebar-activity">
                      {latestSidebarActivity.map((activity) => {
                        const album = activity.album || {};
                        const targetUser = activity.targetUser || {};
                        const actionLabelByType = {
                          saved_album: "Saved",
                          listen: activity.source === "automatic" ? "Listened · Automatic" : "Listened",
                          review: "Reviewed",
                          liked_album: "Liked",
                          liked_review: "Liked",
                          follow: "Followed",
                          ranked_album: "Ranked",
                          review_comment: "Commented",
                          comment_reply: "Replied",
                        };
                        const actionLabel = suggestionActivityLabels(activity)?.label || actionLabelByType[activity.type] || "Activity";
                        const activityPath = activity.type === "follow" && targetUser.userId
                          ? `/profile/${encodeURIComponent(targetUser.userId)}`
                          : activity.type === "review_comment" || activity.type === "comment_reply"
                            ? `/review/${activity.reviewId}#comment-${activity.commentId}`
                            : `/album/${album.albumId}`;

                        return (
                          <Link
                            className="profile-sidebar-activity-row"
                            key={activity.id}
                            to={activityPath}
                          >
                            {activity.type === "follow" ? (
                              targetUser.imageUrl ? (
                                <img className="profile-cover" src={targetUser.imageUrl} alt={`${targetUser.username || "Profile"} avatar`} />
                              ) : (
                                <div className="profile-cover-fallback">Profile</div>
                              )
                            ) : (
                              <AlbumCover src={album.cover} title={album.title || "Album"} />
                            )}
                            <div>
                              <span className={activity.type === "listen" ? "profile-listen-badge" : undefined}>{activity.type === "listen" && <span aria-hidden="true">♫ </span>}{actionLabel}</span>
                              <strong>
                                {activity.type === "follow"
                                  ? targetUser.username || targetUser.userId || "rescened user"
                                  : album.title || "Untitled album"}
                              </strong>
                              {activity.type === "listen" && activity.listenedOn && (
                                <time dateTime={activity.listenedOn}>Listened {formatDate(`${activity.listenedOn}T12:00:00`)}</time>
                              )}
                              <time dateTime={activity.createdAt}>{activity.type === "listen" ? "Logged " : ""}{formatDate(activity.createdAt)}</time>
                            </div>
                          </Link>
                        );
                      })}
                    </div>
                  )}
                </div>

                <div className="profile-sidebar-section">
                  <h3>Ratings Scale</h3>
                  <div className="profile-rating-scale" aria-label="Rating scale">
                    <span>1</span>
                    <div />
                    <span>5</span>
                  </div>
                </div>

              </div>
            </div>
          </aside>
          )}
        </div>
      </section>
    </>
  );
}

export default Account;
