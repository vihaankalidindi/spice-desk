# Splice Desk

Splice Desk turns a prompt into an editable commentary-video draft. It finds source material and reusable footage, writes scene narration, and assembles a preview with foreground facts and spoken captions.

## Get started

1. Open the latest release and choose the Windows 11 x64 installer or the macOS disk image for Apple Silicon and macOS 13 or later. On a Mac, open the disk image and drag Splice Desk into Applications. [Latest release](../../releases/latest)
2. Choose **Try sample** for an offline commentary cut, or **Start blank project** to build a video by hand.
3. To generate a first cut, add a Google AI Studio Gemini key in **Settings**, then enter a prompt. A free-tier project can use the app within Google's quotas. Short-form supports targets of 15 seconds to 3 minutes and long-form supports 3 to 30 minutes. Both can be vertical or landscape.
4. Use the scene timeline to select, reorder, add, duplicate, or remove scenes. **Script** edits narration and foreground text. **Scene** lets you choose clips, set their in-points and duration, and fit or fill the frame.
5. Preview individual scenes as you work, then build a fresh full preview and choose **Approve and export**.

Short projects start with **Commentary inset** and **Word by word** captions. When adjacent scenes use the same moving background, Splice Desk continues it across inset cuts. Set a background in-point to start it at a different time.

Long projects start with **Blurred extension**. The sharp shot plays over a softly blurred copy of the same footage. **Fit** keeps the whole shot visible, and **Fill** crops it to the shape of the foreground. Use **Footage layout** to switch to **Two panels** or **Full frame**.

Target length guides the script. The actual duration follows the narration and pacing. Both formats export a 1080p H.264 MP4 with AAC narration. Commentary insets use 60 frames per second when a selected clip runs at 50 fps or faster. Other exports use 30 frames per second. A separate credits file includes source links and footage attribution.

The sample uses excerpts from real footage recorded above clouds, from the ISS, and at Grand Canyon National Park. [Sample footage credits](assets/demo-footage/CREDITS.md)

## What runs where

Gemini receives the prompt, relevant source excerpts, and revision instructions. Wikipedia and Wikimedia Commons supply article excerpts and footage metadata. Imported clips, neural narration, preview composition, and MP4 export stay on your computer. Splice Desk bundles the Supertonic 3 English voice, the English MFA model for caption timing, and FFmpeg. Once footage is available locally, preview and export work offline. The app stores your Gemini key with Windows user protection or the macOS Keychain. Model licenses and credits ship in the installer.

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
