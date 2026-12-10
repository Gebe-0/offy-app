# FAQ and Known Issues

See also: [README](../README.md) · [Storage](./STORAGE.md) · [Privacy](./PRIVACY.md)

Answers to the most common desktop issues. If yours is not listed here, open an
[issue](https://github.com/Gebe-0/offy-app/issues/new/choose) or ask in
[Discussions](https://github.com/Gebe-0/offy-app/discussions).

## Tracks do not play ("Track unavailable", "track failed")

OFFY streams audio directly from YouTube Music on your device, so playback stops working
when YouTube is blocked or throttled on your network or region.

1. Open <https://music.youtube.com> in a standard web browser on the same computer and
   network and play a song there.
2. If that fails too, the restriction is on your connection: enable a VPN, or sign in to
   your YouTube account in **Settings → YouTube**, and retry.
3. If YouTube Music plays in the browser but OFFY fails on the latest release, open a bug
   report with your OFFY version (`Settings → About`) and error details.

## Playlist import fails

Imports read the playlist from the source service (Spotify, Apple Music, Deezer,
SoundCloud, or YouTube) and match tracks on YouTube Music from your device. Verify that
both the source site and <https://music.youtube.com> open in your browser, use a VPN if
blocked, and check that the playlist is public (or sign in to Spotify in OFFY for private
Spotify playlists).

## macOS says OFFY is damaged or cannot be opened

macOS builds are currently unsigned. Move `OFFY.app` to `/Applications`, then run once in
Terminal:

```bash
xattr -dr com.apple.quarantine /Applications/OFFY.app
```

Alternatively, right-click `OFFY.app` and select **Open**. Updates on macOS are installed
by downloading the new release manually.

## Registration returns HTTP 429 or rejects my email

- **HTTP 429**: Indicates either temporary rate limiting or that an account was already
  registered from your IP address (registration is limited to one account per IP). Wait a
  few minutes and retry; if you are behind a shared VPN or public Wi-Fi, try from a
  private connection.
- **Email domain not allowed**: Registration accepts Gmail, Proton, Hotmail, and Outlook
  domains to block disposable/temporary email abuse.

## Linux asks me to sign in again after restart

When no OS secret-service keyring (such as `gnome-keyring` or `kwallet`) is available and
Electron falls back to `basic_text`, OFFY keeps your session in memory only instead of
writing unencrypted credentials to disk. Install and unlock a system keyring to persist
sign-in across restarts.

## Where does OFFY keep my data, and what does it send?

See [STORAGE.md](./STORAGE.md) and [PRIVACY.md](./PRIVACY.md).
