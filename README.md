# phone-cam

Stream an iPhone camera to another phone over WebRTC, in HD.

Live at: https://nittin-10.github.io/phone-cam/

The video goes directly from one phone to the other. PeerJS's free public
server is only used to introduce the two phones. Nothing is recorded or stored.

## Camera phone (iPhone, Safari)

1. Settings → Display & Brightness → **Auto-Lock → Never**.
2. Plug the phone in and place it where you want the camera.
3. Open the link in **Safari**. Optional: Share → **Add to Home Screen**.
4. Enter a passphrase, choose resolution and camera, and tap **Start camera**.
5. Allow camera access when Safari asks.
6. Leave Safari open in front. **Dim** blacks out the screen while the camera keeps streaming; tap to wake.

## Viewer phone (Android, Chrome)

1. Open the link in **Chrome**. Optional: ⋮ → **Add to Home screen**.
2. Enter the **same passphrase** and tap **Watch**.
3. **Unmute** turns on sound (if the camera sends it), **Full screen** goes landscape,
   and tapping the video hides the controls.

## Notes

- Use a long passphrase that's hard to guess: anyone who knows it can watch.
- The passphrase is saved in each phone's browser so you don't retype it.
- If the camera phone locks or Safari goes to the background, the stream stops.
  The viewer keeps retrying and reconnects automatically once the camera is back.
- After reloading the camera page, it can take up to a minute before it shows
  "Online" again, while the server releases the old connection.
