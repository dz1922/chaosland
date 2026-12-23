// Screenshots picked, pasted into the question box or dropped on the AI panel. They wait above the question box until
// the message is sent (chat-holdings.js then puts them into a holdings draft); nothing here writes to the ledger.

const MAX_CHAT_PICTURES = 5;

// biome-ignore lint/correctness/noUnusedVariables: used by workbench.js
function createChatPictures({ guard, say, changed, busy }) {
  const box = el("chat-files");
  const items = el("chat-files-list");
  let pictures = [];
  let picking = false;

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
      // A picture from the system dialog is held by the app itself, so there is only its name to show here.
      const image = create(picture.thumb ? "img" : "span", picture.thumb ? "" : "ai-file-mark", picture.thumb ? null : "图");
      if (picture.thumb) {
        image.src = picture.thumb;
        image.alt = "";
      } else image.setAttribute("aria-hidden", "true");
      const name = create("span", "ai-file-name", picture.name);
      name.title = picture.name;
      const drop = chatButton(
        "ai-file-remove",
        "×",
        () => {
          pictures = pictures.filter((p) => p !== picture);
          render();
        },
        busy(),
      );
      drop.setAttribute("aria-label", `移除截图：${picture.name}`);
      item.append(image, name);
      if (picture.file) item.append(create("span", "ai-file-size tabular", pictureSize(picture.file.size)));
      item.append(drop);
      items.append(item);
    }
    box.hidden = pictures.length === 0;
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

  /** Opens the system dialog; the chosen pictures wait above the question box like pasted ones. */
  async function pick() {
    const started = guard();
    if (picking || busy() || !formGuardCurrent(started)) return;
    picking = true;
    say("");
    try {
      const { files } = await api.screenshot.pickFiles({ ...started });
      if (!formGuardCurrent(started)) return;
      const room = MAX_CHAT_PICTURES - pictures.length;
      pictures.push(...files.slice(0, Math.max(0, room)).map((f) => ({ token: f.token, name: f.name, thumb: "" })));
      if (files.length > room) say(`一次最多放 ${MAX_CHAT_PICTURES} 张截图`);
      render();
    } catch (err) {
      if (formGuardCurrent(started)) say(extractFriendlyError(err));
    } finally {
      picking = false;
    }
  }

  return {
    add: (files) => void add(files),
    pick,
    render,
    list: () => [...pictures],
    count: () => pictures.length,
    /** Takes away the pictures that went into the draft; the others stay for another try. */
    remove(done) {
      pictures = pictures.filter((p) => !done.includes(p));
      render();
    },
    wipe() {
      pictures = [];
      render();
    },
  };
}
