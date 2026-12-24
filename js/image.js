// Image -> base64 helper shared by image-upload surfaces.
// It downscales client-side before a data URL is stored in Firestore.
//
// Why it downscales instead of calling readAsDataURL() on the raw file:
// a Firestore document is capped at 1 MiB, and a phone camera photo is several
// megabytes. Encoding one straight to base64 would blow that limit and the
// write would be rejected. So: shrink to a bounded edge, re-encode as JPEG,
// then produce the data URL.

export const DEFAULT_MAX_EDGE = 720;   // longest side, in pixels
export const DEFAULT_QUALITY = 0.72;   // JPEG quality, 0-1
export const MAX_BASE64_CHARS = 700000; // ~512 KB, leaves headroom in a 1 MiB doc

export async function fileToBase64(file, options = {}) {
  const {
    maxEdge = DEFAULT_MAX_EDGE,
    quality = DEFAULT_QUALITY,
    mimeType = "image/jpeg",
    maxBase64Chars = MAX_BASE64_CHARS
  } = options;

  assertImage(file);
  let edge = maxEdge;
  let compression = quality;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const blob = await downscale(file, edge, compression, mimeType);
    const dataUrl = await blobToDataUrl(blob);
    if (dataUrl.length <= maxBase64Chars) return dataUrl;
    edge = Math.max(240, Math.round(edge * 0.82));
    compression = Math.max(0.38, compression - 0.07);
  }
  throw new Error("That image is still too large after compressing. Try a smaller or clearer image.");
}

function assertImage(file) {
  if (!file) throw new Error("No file selected.");
  if (file.type && !file.type.startsWith("image/")) {
    throw new Error("Please choose an image file.");
  }
}

function loadBitmap(file) {
  // Some browsers expose createImageBitmap but still reject common photo
  // formats (or throw synchronously for HEIC). Falling back to <img> keeps
  // those uploads working wherever the browser's image decoder supports them.
  const viaImage = () => new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Could not read that image. Please choose a JPEG or PNG photo."));
    };
    img.src = url;
  });
  if (typeof createImageBitmap === "function") {
    return Promise.resolve().then(() => createImageBitmap(file)).catch(viaImage);
  }
  return viaImage();
}

async function downscale(file, maxEdge, quality, mimeType) {
  let bitmap;
  try {
    bitmap = await loadBitmap(file);
  } catch (err) {
    if (/Could not read that image/i.test(err.message)) throw err;
    throw new Error("Could not read that image. Please choose a JPEG or PNG photo.");
  }
  const sourceWidth = bitmap.width;
  const sourceHeight = bitmap.height;
  const scale = Math.min(1, maxEdge / Math.max(sourceWidth, sourceHeight));
  const width = Math.max(1, Math.round(sourceWidth * scale));
  const height = Math.max(1, Math.round(sourceHeight * scale));

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(bitmap, 0, 0, width, height);
  if (typeof bitmap.close === "function") bitmap.close();

  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) =>
        blob
          ? resolve(blob)
          : reject(new Error("Could not encode that image.")),
      mimeType,
      quality
    );
  });
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error("Could not convert that image."));
    reader.readAsDataURL(blob);
  });
}
