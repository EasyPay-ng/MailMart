// Mount the in-app notification centre on signed-in pages that do not already
// mount a bell from their page-specific entry point or top-bar trigger.
import { auth, onAuthStateChanged } from "./firebase.js";
import { adminStatus } from "./admin.js";
import { mountNotificationBell } from "./notifications.js";
import { releasePush } from "./push.js";

let activeUid = "";
let pendingUid = "";
let controller = null;
let generation = 0;

onAuthStateChanged(auth, async (user) => {
  if (!user) {
    generation += 1;
    activeUid = "";
    pendingUid = "";
    controller?.stop();
    controller = null;
    releasePush();
    return;
  }
  if (user.uid === activeUid || user.uid === pendingUid) return;

  const run = ++generation;
  pendingUid = user.uid;
  controller?.stop();
  controller = null;
  let isAdmin = false;
  try { isAdmin = (await adminStatus(user)).isAdmin; }
  catch (error) { console.warn("Notification role could not be checked:", error); }
  if (run !== generation || pendingUid !== user.uid) return;

  pendingUid = "";
  activeUid = user.uid;
  controller = mountNotificationBell(user, { isAdmin });
});
