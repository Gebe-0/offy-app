import { startPoTokenWorker } from "./potoken-preload";

if (location.protocol === "https:" && location.hostname === "www.youtube.com") {
  startPoTokenWorker();
}
