# Splice Desk

Splice Desk turns a prompt into an editable commentary-video draft. It finds source material and reusable footage, writes scene narration, and assembles a preview with foreground facts and spoken captions.

## Get started

1. Download the Windows x64 installer from the [latest release](../../releases/latest), run it on a 64-bit Windows 11 PC, and open Splice Desk.
2. Choose **Try sample** for an offline cut with real footage, or **Start blank project** to build a video by hand.
3. To generate a first cut, add a Google AI Studio Gemini key in **Settings**, then enter a prompt. A free-tier project can use the app within Google's quotas. Short-form supports targets of 15 seconds to 3 minutes and long-form supports 3 to 30 minutes. Both can be vertical or landscape.
4. Use the scene timeline to select, reorder, add, duplicate, or remove scenes. **Script** edits the narration and foreground. **Scene** lets you choose footage or a title card, set a clip in-point and scene duration, and fit or fill the frame.
5. Preview individual scenes as you work, then build a fresh full preview and choose **Approve and export**.

Target length guides the script. The actual duration follows the generated narration and pacing. Both layouts export a 1080p H.264/AAC MP4 at 30 frames per second. The export includes a separate text file with links and footage credits for use when publishing.

The sample uses excerpts from real footage recorded above clouds, from the ISS, and at Grand Canyon National Park. [Sample footage credits](assets/demo-footage/CREDITS.md)

## What runs where

Gemini receives the prompt, relevant source excerpts, and revision instructions. Wikipedia and Wikimedia Commons supply article excerpts and footage metadata. Imported clips, neural narration, preview composition, and MP4 export stay on your computer. The installer bundles an English AI voice powered by Supertonic 3 and an FFmpeg encoder. Once needed footage is cached, preview and export work without internet access. Your Gemini key is encrypted with Windows user protection. The bundled voice model is subject to the Supertonic 3 OpenRAIL-M terms included with the installer.

The app stores imported footage and downloaded media under the Windows user profile. Save a project as a `.splice.json` file. Project files reopen on the same PC with their local media cache.

## Build from source

Use Node.js 22.12 or newer on Windows x64.

```powershell
npm ci
npm run package:windows
```

The build stages the Windows FFmpeg tools, neural voice runtime and model, and produces an NSIS installer in `release/`. Third-party notices are included with the staged runtime assets. For development, stage the local voice for your platform, provide FFmpeg and FFprobe on PATH, and run `npm start`.
