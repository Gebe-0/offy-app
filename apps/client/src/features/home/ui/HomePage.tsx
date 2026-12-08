import { useState, useEffect } from "react";
import { Search3Fill } from "@mingcute/react";
import PopularTracksSection from "./PopularTracksSection";
import DailyMixesSection from "./DailyMixesSection";
import MyWaveHero, { MyWaveBackdrop } from "./MyWaveHero";
import HomePageSkeleton, { MixesSectionSkeleton } from "./HomePageSkeleton";
import { usePopularTracksAllTime } from "../hooks/usePopularTracks";
import { useListeningNow } from "../hooks/useListeningNow";
import ListeningNowSection from "./ListeningNowSection";
import { useRecentlyPlayed } from "../hooks/useRecentlyPlayed";
import { useDailyMixes } from "../hooks/useDailyMixes";
import { useMostSaved, usePopularAlbums } from "../hooks/useExploreCollections";
import { useTranslation } from "@/languages";
import { useModalStore } from "@/features/library/store/modalStore";
import { usePlayerStore } from "@/features/player";
import Button from "@/shared/ui/Button";
import { useHomeBackdrop } from "../hooks/useHomeBackdrop";

export default function HomePage() {
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const onActivated = () => setAttempt((n) => n + 1);
    window.addEventListener("offy:subscription-activated", onActivated);
    return () =>
      window.removeEventListener("offy:subscription-activated", onActivated);
  }, []);
  return <HomeFeed key={attempt} onRetry={() => setAttempt((n) => n + 1)} />;
}

function HomeFeed({ onRetry }: { onRetry: () => void }) {
  const { t } = useTranslation();

  const { tracks: listeningNow, isLoading: tracksLoading } = useListeningNow();
  const { data: popularTracksAllTime, isLoading: allTimeLoading } =
    usePopularTracksAllTime(20);
  const {
    data: recentlyPlayed,
    isLoading: recentLoading,
    isError: recentError,
  } = useRecentlyPlayed(20);
  const { items: popularAlbums, isLoading: albumsLoading } = usePopularAlbums();
  const { items: mostSaved, isLoading: savedLoading } = useMostSaved();
  const {
    data: dailyMixes,
    isLoading: mixesLoading,
    isError: mixesError,
  } = useDailyMixes();
  const hasMixes = dailyMixes.length > 0;
  const hasCurrentTrack = usePlayerStore((s) => Boolean(s.currentTrack));
  const homeBackdrop = useHomeBackdrop(dailyMixes);

  const hasMixesSlot = hasMixes || mixesLoading;
  const isNewAccount =
    !recentLoading &&
    !mixesLoading &&
    !recentError &&
    !mixesError &&
    !hasMixes &&
    !hasCurrentTrack &&
    recentlyPlayed.length === 0;
  const isDataLoading =
    tracksLoading ||
    allTimeLoading ||
    recentLoading ||
    albumsLoading ||
    savedLoading ||
    (recentlyPlayed.length === 0 && mixesLoading);

  const isReady = !isDataLoading;
  const nothingLoaded =
    !mixesLoading &&
    !hasMixes &&
    popularAlbums.length === 0 &&
    listeningNow.length === 0 &&
    !recentlyPlayed?.length &&
    !popularTracksAllTime?.length &&
    mostSaved.length === 0 &&
    (recentError || mixesError);
  const [skeletonExited, setSkeletonExited] = useState(() => !isDataLoading);

  useEffect(() => {
    if (isReady && !skeletonExited) {
      const timer = setTimeout(() => {
        setSkeletonExited(true);
      }, 400);
      return () => clearTimeout(timer);
    }
  }, [isReady, skeletonExited]);

  return (
    // the header only sits on the right now, so the feed starts at the top:
    // the 36px "Your Mixes" row is centred on the sidebar logo (16px + 23px / 2)
    <div className="relative h-full w-full overflow-y-auto overflow-x-hidden bg-transparent pt-[10px] pb-(--page-inset-bottom)">
      {isReady && !nothingLoaded && !isNewAccount && <MyWaveBackdrop />}
      <div className="relative z-1 grid grid-cols-1 items-start w-full">
        {isReady && nothingLoaded && (
          <div className="col-start-1 row-start-1 flex min-h-[60vh] w-full flex-col items-center justify-center gap-[6px] px-[24px] text-center">
            <span className="text-title font-[600] text-text-primary">
              {t("home.load_failed")}
            </span>
            <span className="text-body text-text-secondary">
              {t("playlist.load_failed_desc")}
            </span>
            <Button
              variant="secondary"
              onClick={onRetry}
              className="mt-[10px] !h-[36px] !rounded-[10px] !border-0 px-[16px]"
            >
              {t("offline.try_again")}
            </Button>
          </div>
        )}

        {isReady && !nothingLoaded && isNewAccount && (
          <div className="col-start-1 row-start-1 flex min-h-[65vh] w-full flex-col items-center justify-center gap-[14px] px-[24px] text-center">
            <div className="flex max-w-[380px] flex-col gap-[6px]">
              <h2 className="m-0 text-heading font-[600] text-text-primary">
                {t("home.new_account_title")}
              </h2>
              <p className="m-0 text-body leading-relaxed text-text-tertiary">
                {t("home.new_account_desc")}
              </p>
            </div>
            <button
              type="button"
              onClick={() => useModalStore.getState().openSearch()}
              className="mt-[2px] inline-flex !h-[36px] cursor-pointer items-center gap-[6px] rounded-lg border border-border-primary bg-bg-elevated px-[16px] text-body font-[500] text-text-primary transition-all hover:bg-border-alpha-14 active:scale-[0.96]"
            >
              <Search3Fill size={15} />
              <span>{t("home.new_account_cta")}</span>
            </button>
          </div>
        )}

        {isReady && !nothingLoaded && !isNewAccount && (
          <div className="col-start-1 row-start-1 w-full pb-[16px]">
            <MyWaveHero />
            {mixesLoading ? (
              <MixesSectionSkeleton />
            ) : (
              hasMixes && (
                <div style={{ animation: "page-enter 200ms ease-out" }}>
                  <DailyMixesSection
                    mixes={dailyMixes}
                    headingMarginTop="mt-0"
                    accentCoverUrl={homeBackdrop.cover}
                  />
                </div>
              )
            )}

            {popularAlbums.length > 0 && (
              <PopularTracksSection
                title={t("home.popularAlbums")}
                items={popularAlbums}
                headingMarginTop={hasMixesSlot ? "mt-[22px]" : "mt-[14px]"}
              />
            )}

            {listeningNow.length > 0 && (
              <ListeningNowSection
                title={t("home.whatEveryonesOn")}
                tracks={listeningNow}
                headingMarginTop={
                  hasMixesSlot || popularAlbums.length > 0
                    ? "mt-[22px]"
                    : "mt-[14px]"
                }
              />
            )}

            {recentlyPlayed && recentlyPlayed.length > 0 && (
              <PopularTracksSection
                title={t("home.jumpBackIn")}
                items={recentlyPlayed}
                headingMarginTop="mt-[22px]"
              />
            )}

            {popularTracksAllTime && popularTracksAllTime.length > 0 && (
              <PopularTracksSection
                title={t("home.mostListened")}
                items={popularTracksAllTime}
                headingMarginTop="mt-[22px]"
              />
            )}

            {mostSaved.length > 0 && (
              <PopularTracksSection
                title={t("home.mostSaved")}
                items={mostSaved}
                headingMarginTop="mt-[22px]"
              />
            )}
          </div>
        )}

        {!skeletonExited && (
          <div
            className={`col-start-1 row-start-1 w-full z-10 transition-opacity duration-300 ease-out ${
              isReady
                ? "opacity-0 pointer-events-none"
                : "opacity-100 pointer-events-auto"
            }`}
            onTransitionEnd={(event) => {
              if (event.target === event.currentTarget) setSkeletonExited(true);
            }}
          >
            <HomePageSkeleton />
          </div>
        )}
      </div>
    </div>
  );
}
