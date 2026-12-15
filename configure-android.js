const fs = require('fs');
const path = require('path');

const rootDir = path.resolve(__dirname, '..');
const androidDir = path.join(rootDir, 'android');
const appSrcMain = path.join(androidDir, 'app', 'src', 'main');
const manifestPath = path.join(appSrcMain, 'AndroidManifest.xml');
const mainActivityPath = path.join(appSrcMain, 'java', 'com', 'survival3d', 'app', 'MainActivity.java');
const resDir = path.join(appSrcMain, 'res');
const customIconsDir = path.join(rootDir, 'android-icons');

if (!fs.existsSync(androidDir)) {
  console.error('Folder android/ belum ditemukan. Jalankan "npx cap add android" terlebih dahulu.');
  process.exit(1);
}

// 1. Update AndroidManifest.xml -> Kunci otomatis mode miring (sensorLandscape) & izinkan internet
if (fs.existsSync(manifestPath)) {
  let manifest = fs.readFileSync(manifestPath, 'utf8');

  if (!manifest.includes('android:screenOrientation=')) {
    manifest = manifest.replace(
      /(<activity[^>]*android:name="[^"]*MainActivity")/,
      '$1\n            android:screenOrientation="sensorLandscape"'
    );
  } else {
    manifest = manifest.replace(
      /android:screenOrientation="[^"]*"/,
      'android:screenOrientation="sensorLandscape"'
    );
  }

  if (!manifest.includes('android.permission.INTERNET')) {
    manifest = manifest.replace(
      '<application',
      '    <uses-permission android:name="android.permission.INTERNET" />\n\n    <application'
    );
  }

  fs.writeFileSync(manifestPath, manifest, 'utf8');
  console.log('[OK] AndroidManifest.xml diatur ke mode sensorLandscape + INTERNET.');
}

// 2. Update MainActivity.java -> Fullscreen Immersive sejati + Layar tetap menyala saat bermain
const mainActivityCode = `package com.survival3d.app;

import android.os.Bundle;
import android.view.WindowManager;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        hideSystemBars();
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) {
            hideSystemBars();
        }
    }

    private void hideSystemBars() {
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        WindowInsetsControllerCompat controller =
            WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        if (controller != null) {
            controller.hide(WindowInsetsCompat.Type.systemBars());
            controller.setSystemBarsBehavior(
                WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            );
        }
    }
}
`;

fs.mkdirSync(path.dirname(mainActivityPath), { recursive: true });
fs.writeFileSync(mainActivityPath, mainActivityCode, 'utf8');
console.log('[OK] MainActivity.java diperbarui (Immersive Fullscreen + Keep Screen On).');

// 3. Pasang ikon launcher khusus Survival 3D ke semua resolusi mipmap Android
if (fs.existsSync(customIconsDir)) {
  const anydpiDir = path.join(resDir, 'mipmap-anydpi-v26');
  if (fs.existsSync(anydpiDir)) {
    fs.rmSync(anydpiDir, { recursive: true, force: true });
  }

  const folders = fs.readdirSync(customIconsDir);
  for (const folder of folders) {
    const srcFolder = path.join(customIconsDir, folder);
    const dstFolder = path.join(resDir, folder);
    if (!fs.statSync(srcFolder).isDirectory()) continue;
    fs.mkdirSync(dstFolder, { recursive: true });
    for (const file of fs.readdirSync(srcFolder)) {
      fs.copyFileSync(path.join(srcFolder, file), path.join(dstFolder, file));
    }
  }
  console.log('[OK] Ikon aplikasi Android berhasil dipasang.');
}
