import { Suspense, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api, toClientTrack } from "@/shared/api";
import { useAuthStore } from "@/features/auth";
import { useJamStore } from "@/features/jam";
import { playerEngine } from "@/features/player";
import { SharedProfileModal } from "@/features/profile";
import { onOpenProfileRequest } from "@/shared/utils/openProfile";

interface DeeplinkTarget {
  type: "artist" | "album" | "playlist" | "track" | "profile" | "jam";
  id: string;
}

function waitForAuthReady(run: (authenticated: boolean) => void): () => void {
  const { status } = useAuthStore.getState();
  if (status !== "initializing") {
    run(status === "authenticated");
    return () => {};
  }
  const unsub = useAuthStore.subscribe((state) => {
    if (state.status !== "initializing") {
      unsub();
      run(state.status === "authenticated");
    }
  });
  return unsub;
}

// opens shared entities arriving via liner:// deeplinks (main pre-validates)
export default function DeeplinkHandler() {
  const navigate = useNavigate();
  // a shared profile opens as a modal over whatever page is showing, so it is not a route
  const [profileUsername, setProfileUsername] = useState<string | null>(null);
  const [hasOpenedProfile, setHasOpenedProfile] = useState(false);
  if (profileUsername && !hasOpenedProfile) setHasOpenedProfile(true);

  useEffect(() => {
    const authWaits = new Set<() => void>();
    const desktop = window.linerElectron ?? window.offyElectron;
    const off = desktop?.onDeeplink((target: DeeplinkTarget) => {
      let cancel: (() => void) | undefined;
      cancel = waitForAuthReady((authenticated) => {
        if (cancel) authWaits.delete(cancel);
        if (!authenticated) return;

        if (target.type === "jam") {
          void useJamStore.getState().joinJam(target.id);
          useJamStore.getState().openModal();
          return;
        }
        void (async () => {
          try {
            switch (target.type) {
              case "artist":
                navigate(`/artist?id=${encodeURIComponent(target.id)}`);
                break;
              case "album":
                navigate(
                  `/collection?type=album&id=${encodeURIComponent(target.id)}`,
                );
                break;
              case "playlist":
                navigate(
                  `/collection?type=playlist&id=${encodeURIComponent(target.id)}`,
                );
                break;
              case "track": {
                const track = toClientTrack(await api.getTrack(target.id));
                playerEngine.playTrack(
                  track,
                  [track],
                  track.artists,
                  track.coverUrl,
                );
                navigate("/player");
                break;
              }
              case "profile":
                setProfileUsername(target.id);
                break;
            }
          } catch {
            // unknown id or offline, stay where we are
          }
        })();
      });
      if (useAuthStore.getState().status === "initializing") {
        authWaits.add(cancel);
      }
    });
    return () => {
      off?.();
      for (const cancel of authWaits) cancel();
    };
  }, [navigate]);

  useEffect(() => onOpenProfileRequest(setProfileUsername), []);

  if (!hasOpenedProfile) return null;
  return (
    <Suspense fallback={null}>
      <SharedProfileModal
        username={profileUsername}
        onClose={() => setProfileUsername(null)}
      />
    </Suspense>
  );
}
