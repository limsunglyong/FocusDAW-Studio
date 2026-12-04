## What's New in v2.13.7

### New Features
- WAVE [PEAK | POWER] in the toolbar: PEAK shows sample peaks, POWER shows RMS level — your choice is remembered

### Improvements
- MP3, M4A and other compressed files keep everything above 0 dBFS when they load, instead of being cut at 0 dBFS
- Waveforms are drawn as solid shapes with a lighter outline, so a loud, mastered song no longer looks clipped
- Split (C) and Join (J) now work only on Audio In and Bounce tracks — use Convert to Bounce Track to edit a file track's clips
- With Repeat on, Return to start goes to the start of the repeat range, and the ← → , . keys stay inside the range
- The Mixer window opens wide enough for all channels, up to the width of your screen
- The Advanced Effects windows use the same names and order as the menu: Ambience, Auto Panning, Equalizer Setup

### Fixes
- Exported files starting 8 ms late and losing the last 8 ms of the song
- Merge Tracks / Convert to Bounce Track: a track with the vocal Comp on came out 6 ms late and quieter for its first moments; an HPF or EQ that was off still changed the sound slightly
- Merge Tracks fading out audio around clip edges, and a short dropout where a song split across two tracks meets (playback and Merge)
- The playbar freezing after Return to start with Repeat on
- The Mixer window cutting off the last channel with many tracks

FocusDAW Studio is free and open source under the GNU AGPLv3.
