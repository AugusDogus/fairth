# Provisioning artifacts

This directory is intentionally empty. Do not commit account data, Google packages, or downloaded APKs and modules.

Create these directories locally:

```text
artifacts/
├── apks/
│   └── PixelMask and other additional APKs
└── modules/
    └── LSPosed Zygisk release ZIP
```

The selected Redroid image must already contain a working, licensed GApps installation, Google Photos, and Magisk. The included Fairth image builder adds Google Photos from OpenGApps. The Android worker automatically installs every additional APK and then every Magisk module in lexical order and enables Zygisk. After changing the artifacts, run `bin/fairth-android down` and then `bin/fairth-android up`, which recreates Android as needed to activate them. `bin/fairth-android reconcile` also installs them on a running appliance, but exits with status 75 when that recreation is still required.

PixelMask's current package name is `com.kinginu.pixelmask`. After installation, Fairth enables it in LSPosed, scopes it to PixelMask and `com.google.android.apps.photos`, and verifies those rows; `bin/fairth-android up` recreates Android to activate it. The worker changes only PixelMask's LSPosed module and scope records.
