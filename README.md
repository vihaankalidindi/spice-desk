# Splice Desk

Splice Desk turns a prompt into an editable commentary-video draft. It finds source material and reusable footage, writes scene narration, and assembles a preview with foreground facts and spoken captions.

## Get started

1. Open the latest release and choose the Windows 11 x64 installer or the macOS disk image for Apple Silicon and macOS 13 or later. On a Mac, open the disk image and drag Splice Desk into Applications. [Latest release](../../releases/latest)
2. Choose **Try sample** for an offline cut with two moving visuals, or **Start blank project** to build a video by hand.
3. To generate a first cut, add a Google AI Studio Gemini key in **Settings**, then enter a prompt. A free-tier project can use the app within Google's quotas. Short-form supports targets of 15 seconds to 3 minutes and long-form supports 3 to 30 minutes. Both can be vertical or landscape.
4. Use the scene timeline to select, reorder, add, duplicate, or remove scenes. **Script** edits narration and foreground text. **Scene** lets you pick the first and second clips, set their in-points, choose the scene duration, and fit or fill the frame.
5. Preview individual scenes as you work, then build a fresh full preview and choose **Approve and export**.

The default two-panel layout keeps both visuals moving at once. It stacks the shots vertically in portrait and puts them side by side in landscape. Choose **Full frame** to use one visual. The voice reads the on-screen captions.

Target length guides the script. The actual duration follows the narration and pacing. Both formats export a 1080p H.264 MP4 at 30 frames per second with AAC narration when present. The export includes a separate file for links and footage credits.

The sample uses excerpts from real footage recorded above clouds, from the ISS, and at Grand Canyon National Park. [Sample footage credits](assets/demo-footage/CREDITS.md)

## What runs where

Gemini receives the prompt, relevant source excerpts, and revision instructions. Wikipedia and Wikimedia Commons supply article excerpts and footage metadata. Imported clips, neural narration, preview composition, and MP4 export stay on your computer. The app bundles an English AI voice powered by Supertonic 3 and an FFmpeg encoder. Once needed footage is cached, preview and export work offline. The app stores your Gemini key with Windows user protection or the macOS Keychain. The bundled voice model is subject to the included Supertonic 3 OpenRAIL-M terms.

On Apple Silicon, Splice Desk uses the native arm64 voice runtime and attempts H.264 encoding through VideoToolbox for preview and export. If the hardware encoder is unavailable or fails during a render, the app uses its bundled software encoder and reuses the narration.

The Mac app uses ad hoc signing and ships without Apple notarization. macOS may prompt you when you first open it. [Apple's guidance on opening apps](https://support.apple.com/en-us/102445)

The app stores imported footage and downloaded media in your user profile. Save a project as a `.splice.json` file. Project files reopen on the same computer with their local media cache.

## Alpha versions

Alpha releases use `0.MINOR.PATCH`. Increase the middle number for a feature release. Increase the third number for small updates and bug fixes, such as `0.3.0` to `0.3.1`.

## Build from source

Use Node.js 22.12 or newer. On Windows x64, run the following commands.

```powershell
npm ci
npm run package:windows
```

On an Apple Silicon Mac, run the following commands.

```sh
npm ci
npm run package:mac
```

The builds stage FFmpeg, the voice runtime, the model, and third-party notices. The installer or disk image appears in `release/`. For local Mac development, run `npm run stage:mac` followed by `npm start`.
