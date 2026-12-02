# Build the Butil POS APK on GitHub

## Repo layout
Put all of these in the ROOT of your GitHub repo. `www/` must also contain the rest of your app
(index.html, other js/css, images). Only `www/js/print.js` is supplied here, so don't delete your other files.
If your repo already has a `package.json`, `capacitor.config.json` and `android/`, keep yours instead of these.

```
package.json                      <- Capacitor 6 dependencies
capacitor.config.json             <- appId com.saltandpepperr.butil, webDir www
.gitignore
.github/workflows/build-apk.yml   <- the build
scripts/apply-native.sh           <- installs the Bluetooth printer plugin into android/
native/BtPrinterPlugin.java
native/MainActivity.java
native/AndroidManifest.additions.xml
www/js/print.js                   <- replaces your existing print.js
```
Commit and push to `main`. The build runs automatically, or use **Actions > Build Android APK > Run workflow**
(you can type a new versionCode/versionName there, e.g. 16).

## Get the APK
Actions > the latest run > **Artifacts > butil-pos-apk**.

## Debug vs. signed release
- With no secrets set, you get an installable **debug** APK (good for testing the printer).
- For a signed **release** APK, add these under Settings > Secrets and variables > Actions:
  | Secret | Value |
  |---|---|
  | `KEYSTORE_BASE64` | your .p12, base64-encoded: `base64 -w0 butil.p12` (Mac: `base64 -i butil.p12`) |
  | `KEYSTORE_PASSWORD` | keystore password |
  | `KEY_ALIAS` | key alias inside the keystore |
  | `KEY_PASSWORD` | optional, defaults to the keystore password |
  | `KEYSTORE_TYPE` | optional, set `JKS` only if it is a .jks (default PKCS12) |

  Keep the same keystore every time, or tablets will refuse to update the installed app.

## Notes
- If `android/` isn't committed, the workflow runs `npx cap add android` for you. Then the version and
  appId come from `capacitor.config.*`, so set them there.
- The script reads the app's real package name from MainActivity and rewrites the plugin to match, so
  it works even if your appId differs from `com.saltandpepperr.butil`.
- Java 17 vs 21 is chosen automatically from your Capacitor version.
- On the tablet: pair the printer in Android Bluetooth settings, then Printer > Test print and allow
  the "Nearby devices" prompt.
