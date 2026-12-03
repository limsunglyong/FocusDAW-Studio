## What's New in v2.13.3

### New Features
- Right-click a track header for Merge Tracks, Convert to Bounce Track and Delete — works on all selected tracks
- Help ▸ Licenses shows the app's license (GNU AGPLv3) and the open-source components it includes
- Help ▸ About: click the email address to write to us

### Improvements
- Merge Tracks is now lossless: the bounce is a plain 32-bit float sum before Output FX, so it no longer clips at 0 dBFS
- Imported tracks keep their original sample rate while you work (a 48 kHz stem stays 48 kHz); Export converts to the rate you choose
- Waveforms that go above 0 dBFS are drawn in full, with a red line at 0 dBFS and red tips where they go over

### Fixes
- Merged tracks being clipped, having Output FX applied twice, and starting 50 ms early when the song began with silence
- AIFF files failing to load, and tiny level differences in WAV files between editing and playback
- Selecting several tracks and right-clicking a header no longer drops the selection

FocusDAW Studio is free and open source under the GNU AGPLv3.
