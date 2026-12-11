import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

interface YoutubePreferencesState {
  accountPlayback: boolean;
  promptSignIn: boolean;
  syncLibrary: boolean;
  signOutWithOffy: boolean;
  setAccountPlayback: (accountPlayback: boolean) => void;
  setPromptSignIn: (promptSignIn: boolean) => void;
  setSyncLibrary: (syncLibrary: boolean) => void;
  setSignOutWithOffy: (signOutWithOffy: boolean) => void;
}

export const useYoutubePreferences = create<YoutubePreferencesState>()(
  persist(
    (set) => ({
      accountPlayback: true,
      promptSignIn: true,
      syncLibrary: true,
      signOutWithOffy: false,
      setAccountPlayback: (accountPlayback) => set({ accountPlayback }),
      setPromptSignIn: (promptSignIn) => set({ promptSignIn }),
      setSyncLibrary: (syncLibrary) => set({ syncLibrary }),
      setSignOutWithOffy: (signOutWithOffy) => set({ signOutWithOffy }),
    }),
    {
      name: "offy_youtube_preferences",
      storage: createJSONStorage(() => localStorage),
    },
  ),
);

export function prefersAccountPlayback(): boolean {
  return useYoutubePreferences.getState().accountPlayback;
}

export function prefersSignInPrompt(): boolean {
  return useYoutubePreferences.getState().promptSignIn;
}

export function prefersSignOutWithOffy(): boolean {
  return useYoutubePreferences.getState().signOutWithOffy;
}
