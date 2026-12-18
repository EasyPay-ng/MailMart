const INSTALLED_QUERY = window.matchMedia?.("(display-mode: standalone)");
let deferredInstallPrompt = null;
let installDialog = null;

function isInstalled() {
  return Boolean(INSTALLED_QUERY?.matches || window.navigator.standalone === true);
}

function installButtons() {
  return [...document.querySelectorAll("[data-pwa-install]")];
}

function updateInstallButtons() {
  const installed = isInstalled();
  for (const button of installButtons()) {
    button.hidden = installed;
    if (!button.dataset.pwaCustomLabel) {
      button.setAttribute("aria-label", "Install the MailMart app");
      if (button.id === "mmPwaInstall") {
        button.innerHTML = '<span class="mm-pwa-install-icon" aria-hidden="true">⇩</span><span>Install app</span>';
      }
    }
  }
}

function ensureInstallButton() {
  if (document.getElementById("mmPwaInstall")) return;
  const button = document.createElement("button");
  button.id = "mmPwaInstall";
  button.className = "mm-pwa-install";
  button.type = "button";
  button.dataset.pwaInstall = "";
  button.setAttribute("aria-label", "Install the MailMart app");
  button.innerHTML = '<span class="mm-pwa-install-icon" aria-hidden="true">⇩</span><span>Install app</span>';
  document.body.append(button);
}

function instructionCopy() {
  const userAgent = navigator.userAgent || "";
  if (/iPhone|iPad|iPod/i.test(userAgent) || (/Macintosh/i.test(userAgent) && navigator.maxTouchPoints > 1)) {
    return {
      subtitle: "Add MailMart to your Home Screen for an app-style experience. Safari is required for this step.",
      steps: [
        'Open this page in <b>Safari</b> if it is not already open there.',
        'Tap Safari’s <b>Share</b> button at the bottom of the screen.',
        'Choose <b>Add to Home Screen</b>, then tap <b>Add</b>.'
      ]
    };
  }
  if (/Android/i.test(userAgent)) {
    return {
      subtitle: "Install MailMart on this device to launch it from your Home Screen.",
      steps: [
        'Open the browser menu <b>⋮</b> in Chrome or your supported browser.',
        'Tap <b>Install app</b> or <b>Add to Home screen</b>.',
        'Confirm the prompt. MailMart will appear with your other apps.'
      ]
    };
  }
  return {
    subtitle: "Install MailMart as a desktop app for a focused, app-style window.",
    steps: [
      'In Chrome or Edge, open the <b>Install</b> icon in the address bar, or open the browser menu.',
      'Choose <b>Install MailMart</b> or <b>Install this site as an app</b>.',
      'Confirm the prompt. You can then launch MailMart from your apps menu.'
    ]
  };
}

function getInstallDialog() {
  if (installDialog) return installDialog;
  installDialog = document.createElement("dialog");
  installDialog.className = "mm-install-dialog";
  installDialog.id = "mmInstallDialog";
  installDialog.setAttribute("aria-labelledby", "mmInstallTitle");
  installDialog.innerHTML = '<div class="mm-install-dialog-inner"><header><h2 id="mmInstallTitle">Install MailMart</h2><button class="mm-install-close" type="button" aria-label="Close">×</button></header><p class="mm-install-subtitle"></p><ol></ol><button class="mm-install-done" type="button">Got it</button></div>';
  document.body.append(installDialog);
  const close = () => installDialog.close?.();
  installDialog.querySelector(".mm-install-close").addEventListener("click", close);
  installDialog.querySelector(".mm-install-done").addEventListener("click", close);
  installDialog.addEventListener("click", (event) => {
    if (event.target === installDialog) close();
  });
  installDialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    close();
  });
  return installDialog;
}

function showInstallInstructions() {
  const dialog = getInstallDialog();
  const copy = instructionCopy();
  dialog.querySelector(".mm-install-subtitle").textContent = copy.subtitle;
  dialog.querySelector("ol").innerHTML = copy.steps.map((step) => `<li>${step}</li>`).join("");
  if (typeof dialog.showModal === "function") dialog.showModal();
  else dialog.setAttribute("open", "");
}

async function installMailMart() {
  if (isInstalled()) return;
  if (!deferredInstallPrompt) {
    showInstallInstructions();
    return;
  }

  const promptEvent = deferredInstallPrompt;
  deferredInstallPrompt = null;
  try {
    await promptEvent.prompt();
    const choice = await promptEvent.userChoice;
    if (choice?.outcome === "accepted") {
      for (const button of installButtons()) button.hidden = true;
    } else {
      updateInstallButtons();
    }
  } catch (error) {
    console.warn("MailMart install prompt could not be opened:", error);
    showInstallInstructions();
  }
}

ensureInstallButton();
updateInstallButtons();
document.addEventListener("click", (event) => {
  const button = event.target.closest?.("[data-pwa-install]");
  if (!button || button.hidden) return;
  event.preventDefault();
  installMailMart();
});

window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();
  deferredInstallPrompt = event;
  updateInstallButtons();
});
window.addEventListener("appinstalled", () => {
  deferredInstallPrompt = null;
  updateInstallButtons();
});
INSTALLED_QUERY?.addEventListener?.("change", updateInstallButtons);

// Use the site directory as scope so this also works from GitHub Pages' /MailMart/ path.
if ("serviceWorker" in navigator) {
  const workerUrl = new URL("sw.js", document.baseURI);
  const scopeUrl = new URL("./", document.baseURI);
  navigator.serviceWorker.register(workerUrl.href, { scope: scopeUrl.pathname })
    .catch((error) => console.warn("MailMart offline support could not be started:", error));
}
