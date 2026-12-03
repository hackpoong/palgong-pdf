'use strict';
// 설치본의 배포 주소 확인, 업데이트 내려받기 및 재시작.
const fs = require('node:fs');
const path = require('node:path');
const { app, autoUpdater: electronUpdater } = require('electron');

const FIRST_CHECK = 30 * 1000;
const CHECK_INTERVAL = 6 * 60 * 60 * 1000;

function debug(...args) {
  if (process.env.ONPDF_DEBUG) console.debug('[ONpdf 업데이트]', ...args);
}

function startUpdates(onReady, beforeQuit) {
  let updater = null;
  let downloadedVersion = null;
  let lastCheck = null;
  const version = app.getVersion();

  function checked(status, latestVersion = null) {
    lastCheck = { status, at: new Date().toISOString(), version: latestVersion };
    debug(status, latestVersion || '');
  }

  async function configure() {
    if (!app.isPackaged) return false;
    const url = process.env.ONPDF_UPDATE_URL?.trim();
    // electron-builder는 build.publish를 resources/app-update.yml에 기록한다.
    const hasPublish = fs.existsSync(path.join(process.resourcesPath, 'app-update.yml'));
    if (!url && !hasPublish) {
      debug('주소 없음');
      return false;
    }

    const { autoUpdater } = require('electron-updater');
    autoUpdater.logger = null;
    autoUpdater.autoInstallOnAppQuit = false;
    if (url) {
      // 6.x는 주소를 덮어써도 다운로드 캐시를 준비할 때 설정 파일을 읽는다.
      if (!hasPublish) autoUpdater.updateConfigPath = path.join(app.getAppPath(), 'package.json');
      autoUpdater.setFeedURL({ provider: 'generic', url });
    } else {
      const publish = await autoUpdater.configOnDisk.value;
      const supported = (publish?.provider === 'generic' && publish.url) ||
        (publish?.provider === 'github' && publish.owner && publish.repo);
      if (!supported) return false;
    }
    autoUpdater.on('update-downloaded', info => {
      if (downloadedVersion === info.version) return;
      downloadedVersion = info.version;
      onReady();
    });
    electronUpdater.once('before-quit-for-update', beforeQuit);
    updater = autoUpdater;
    return true;
  }

  async function check() {
    debug('확인 시작');
    try {
      const result = await updater.checkForUpdates();
      if (!result) return;
      if (result.downloadPromise) await result.downloadPromise;
      checked(result.isUpdateAvailable ? 'downloaded' : 'up-to-date', result.updateInfo.version);
    } catch (e) {
      debug(e.code || e.message);
      checked('error');
    }
  }

  const configured = configure().catch(e => {
    debug(e.code || e.message);
    checked('error');
    return false;
  });
  configured.then(on => {
    if (!on) return;
    setTimeout(() => {
      check();
      setInterval(check, CHECK_INTERVAL).unref();
    }, FIRST_CHECK).unref();
  });

  return {
    info: async () => ({ configured: await configured, version, lastCheck }),
    install: () => {
      if (!downloadedVersion) return false;
      updater.quitAndInstall(true, true);
      return true;
    }
  };
}

module.exports = { startUpdates };
