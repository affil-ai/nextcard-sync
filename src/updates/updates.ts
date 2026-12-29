const manifest = chrome.runtime.getManifest();
const version = document.getElementById("version");
if (version) version.textContent = "nextcard sync " + (manifest.version_name ?? manifest.version);
