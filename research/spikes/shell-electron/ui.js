const a = document.getElementById("a"), s = document.getElementById("s");
window.ui.onChunk((t) => { a.textContent += t; });
window.ui.onStatus((t) => { s.textContent += t + "\n"; });
