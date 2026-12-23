// Screenshots pasted into the question box or dropped on the AI panel. They wait as small previews and go into the
// ordinary 截图导入 steps (same checks, same line-by-line confirmation); nothing here writes to the ledger.

const MAX_CHAT_PICTURES = 5;

// biome-ignore lint/correctness/noUnusedVariables: used by workbench.js
function createChatPictures({ guard, say, changed }) {
  const box = el("chat-files");
  const items = el("chat-files-list");
  const importButton = el("chat-files-import");
  let pictures = [];
  let importing = false;

  /** A small copy as inline data (the page allows no other picture source); throws when it is not a real picture. */
  async function thumbnail(file) {
    const bitmap = await createImageBitmap(file);
    try {
      const canvas = document.createElement("canvas");
      const scale = Math.min(1, 96 / Math.max(bitmap.width, bitmap.height));
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL("image/png");
    } finally {
      bitmap.close();
    }
  }

  function render() {
    clear(items);
    for (const picture of pictures) {
      const item = create("li", "ai-file");
      const image = create("img");
      image.src = picture.thumb;
      image.alt = "";
      const name = create("span", "ai-file-name", picture.name);
      name.title = picture.name;
      const drop = chatButton(
        "ai-file-remove",
        "×",
        () => {
          pictures = pictures.filter((p) => p !== picture);
          render();
        },
        importing,
      );
      drop.setAttribute("aria-label", `移除截图：${picture.name}`);
      item.append(image, name, create("span", "ai-file-size tabular", pictureSize(picture.file.size)), drop);
      items.append(item);
    }
    box.hidden = pictures.length === 0;
    importButton.disabled = importing;
    changed();
  }

  async function add(files) {
    const started = guard();
    if (!formGuardCurrent(started) || files.length === 0) return;
    say("");
    for (const file of files) {
      if (pictures.length >= MAX_CHAT_PICTURES) {
        say(`一次最多放 ${MAX_CHAT_PICTURES} 张截图`);
        break;
      }
      const name = file.name || "粘贴的截图";
      let problem = null;
      let thumb = "";
      try {
        problem = pictureProblem(file, new Uint8Array(await file.slice(0, 8).arrayBuffer()));
        if (!problem) thumb = await thumbnail(file);
      } catch {
        problem = "这张图片打不开";
      }
      // Switched ledger meanwhile: a picture meant for the other one is dropped.
      if (!formGuardCurrent(started)) return;
      if (problem) say(`${name}：${problem}`);
      else if (pictures.length < MAX_CHAT_PICTURES) pictures.push({ file, name, thumb });
      render();
    }
  }

  async function send() {
    if (importing || pictures.length === 0 || !formGuardCurrent(guard())) return;
    importing = true;
    render();
    const sent = pictures;
    let taken = false;
    try {
      taken = await bringShotPictures(sent.map((p) => p.file));
    } catch (err) {
      say(extractFriendlyError(err));
    } finally {
      importing = false;
      if (taken) pictures = pictures.filter((p) => !sent.includes(p));
      render();
    }
  }

  importButton.addEventListener("click", () => void send());
  return {
    add: (files) => void add(files),
    send,
    count: () => pictures.length,
    wipe() {
      pictures = [];
      render();
    },
  };
}
