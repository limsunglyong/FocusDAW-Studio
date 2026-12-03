# Third-Party Notices

FocusDAW Studio is licensed under the GNU Affero General Public License v3.0 or later (see [LICENSE](LICENSE)).
Copyright © 2026 focustone.

FocusDAW Studio includes or distributes the software listed below. Each component remains under its own license and copyright; the license texts are available at the linked project pages and, for npm packages, in each package's directory under `node_modules`.

| Component | License | Used for | Source |
|---|---|---|---|
| JUCE 8 | AGPLv3 (dual-licensed with the commercial JUCE licence; used here under AGPLv3) | Native audio engine — audio devices, playback, file formats, DSP | https://github.com/juce-framework/JUCE |
| SoundTouch | LGPL-2.1 | Time stretching and pitch shifting in the native engine (compiled from source in `juce_skeleton/Source/soundtouch`) | https://www.surina.net/soundtouch/ |
| SoundTouchJS | LGPL-2.1 | Time stretching and pitch shifting for preview | https://github.com/cutterbl/SoundTouchJS |
| FFmpeg (via ffmpeg-static) | GPL-3.0-or-later | Audio decoding and encoding (bundled `ffmpeg` executable) | https://ffmpeg.org · https://github.com/eugeneware/ffmpeg-static |
| LAME (via lamejs) | LGPL-3.0 | MP3 encoding | https://github.com/zhuker/lamejs |
| Meyda | MIT | Audio feature extraction (BPM detection) | https://github.com/meyda/meyda |
| React, React DOM | MIT | User interface | https://github.com/facebook/react |
| Electron | MIT | Desktop application shell | https://github.com/electron/electron |
| electron-updater | MIT | Update checks | https://github.com/electron-userland/electron-builder |

JUCE itself contains further components (FLAC, Ogg Vorbis, zlib, libpng, jpeglib, HarfBuzz and others) under permissive licenses; see `third_party/JUCE/LICENSE.md`.

## Fonts

The following fonts are embedded in `assets/fonts` and are licensed under the SIL Open Font License 1.1 (https://openfontlicense.org):
Cinzel, Elms Sans, Google Sans Flex, Michroma, Nanum Myeongjo, Orbitron, Saira Condensed, Space Grotesk, Space Mono, Tai Heritage Pro.

## Not covered by the AGPL

The FocusDAW Studio name and logo are not licensed for use as the name or logo of other products.
The demo songs in `Demos/` are included for demonstration only and are not licensed under the AGPL.

---

> 📌 유지 규칙(개발 메모): 라이브러리를 더하거나 빼면 이 파일과 [ui-help.jsx](ui-help.jsx)의 `THIRD_PARTY_COMPONENTS`를 함께 고친다.
