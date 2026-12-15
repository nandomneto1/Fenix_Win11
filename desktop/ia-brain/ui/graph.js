(() => {
  "use strict";
  const palette = [
    "#217964",
    "#b87345",
    "#4a788f",
    "#8772a1",
    "#8d874c",
    "#ad6783",
    "#529185",
  ];
  function colors(group) {
    const s = String(group ?? "");
    let n = 0;
    for (let i = 0; i < s.length; i++) n = (n * 31 + s.charCodeAt(i)) >>> 0;
    return palette[n % palette.length];
  }
  function layout(nodes, edges) {
    const n = nodes.length,
      map = new Map(),
      groups = new Map();
    nodes.forEach((node, i) => {
      map.set(node.id, i);
      const key = node.community ?? "default";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(i);
    });
    const points = new Array(n),
      springs = edges
        .map((e) => [map.get(e.source), map.get(e.target)])
        .filter(([a, b]) => a !== undefined && b !== undefined && a !== b);
    const scale = Math.max(1, Math.sqrt(n)) * 12;
    [...groups.values()].forEach((items, index) => {
      const a = index * 2.39996,
        rad =
          groups.size === 1
            ? 0
            : Math.sqrt((index + 0.5) / groups.size) * scale * 1.3;
      items.forEach((k, j) => {
        const phase = j * 2.39996,
          r = Math.sqrt(j + 0.6) * 13;
        points[k] = {
          ...nodes[k],
          x: Math.cos(a) * rad + Math.cos(phase) * r,
          y: Math.sin(a) * rad + Math.sin(phase) * r,
          vx: 0,
          vy: 0,
        };
      });
    });
    for (let step = 0; step < 62; step++) {
      const cool = 1 - step / 65;
      for (let i = 0; i < n; i++) {
        const p = points[i];
        p.vx -= p.x * 0.004;
        p.vy -= p.y * 0.004;
        for (let j = i + 1; j < n; j++) {
          const q = points[j],
            dx = q.x - p.x || 0.0001,
            dy = q.y - p.y || 0.0001,
            d2 = dx * dx + dy * dy + 0.2;
          if (d2 > 21000) continue;
          const f = Math.min(1.5, 168 / d2) / Math.sqrt(d2);
          p.vx -= dx * f;
          p.vy -= dy * f;
          q.vx += dx * f;
          q.vy += dy * f;
        }
      }
      for (const [a, b] of springs) {
        const p = points[a],
          q = points[b],
          dx = q.x - p.x,
          dy = q.y - p.y,
          dist = Math.hypot(dx, dy) || 1,
          f = ((dist - 52) * 0.014) / dist;
        p.vx += dx * f;
        p.vy += dy * f;
        q.vx -= dx * f;
        q.vy -= dy * f;
      }
      points.forEach((p) => {
        p.vx *= 0.73;
        p.vy *= 0.73;
        p.x += p.vx * cool;
        p.y += p.vy * cool;
      });
    }
    return { points, springs };
  }
  class GraphCanvas {
    constructor(canvas, onPick, onOpen) {
      this.canvas = canvas;
      this.ctx = canvas.getContext("2d");
      this.onPick = onPick;
      this.onOpen = onOpen;
      this.points = [];
      this.springs = [];
      this.width = 1;
      this.height = 1;
      this.zoom = 1;
      this.cx = 0;
      this.cy = 0;
      const resize = new ResizeObserver(() => {
        const box = canvas.getBoundingClientRect();
        if (box.width && box.height) {
          const ratio = Math.min(2, window.devicePixelRatio || 1);
          this.width = box.width;
          this.height = box.height;
          canvas.width = Math.round(box.width * ratio);
          canvas.height = Math.round(box.height * ratio);
          this.ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
          this.fit();
        }
      });
      resize.observe(canvas);
      canvas.addEventListener("pointerdown", (e) => {
        if (e.button !== 0) return;
        canvas.setPointerCapture(e.pointerId);
        this.drag = {
          x: e.offsetX,
          y: e.offsetY,
          originX: this.cx,
          originY: this.cy,
          moved: false,
        };
      });
      canvas.addEventListener("pointermove", (e) => {
        if (this.drag) {
          const x = e.offsetX - this.drag.x,
            y = e.offsetY - this.drag.y;
          this.drag.moved ||= Math.hypot(x, y) > 4;
          this.cx = this.drag.originX - x / this.zoom;
          this.cy = this.drag.originY - y / this.zoom;
          this.draw();
        } else {
          const p = this.hit(e.offsetX, e.offsetY);
          canvas.title = p
            ? p.label + " · " + (p.degree || 0) + " links"
            : "Drag to pan · scroll to zoom";
          canvas.style.cursor = p ? "pointer" : "grab";
        }
      });
      canvas.addEventListener("pointerup", (e) => {
        if (this.drag && !this.drag.moved) {
          const p = this.hit(e.offsetX, e.offsetY);
          if (p) this.onPick(p);
        }
        this.drag = null;
      });
      canvas.addEventListener("pointercancel", () => (this.drag = null));
      canvas.addEventListener("dblclick", (e) => {
        const p = this.hit(e.offsetX, e.offsetY);
        if (p) this.onOpen(p);
      });
      canvas.addEventListener(
        "wheel",
        (e) => {
          e.preventDefault();
          this.magnify(e.deltaY < 0 ? 1.12 : 1 / 1.12, e.offsetX, e.offsetY);
        },
        { passive: false },
      );
      canvas.addEventListener("keydown", (e) => {
        if (e.key === "+" || e.key === "=") this.magnify(1.2);
        else if (e.key === "-") this.magnify(1 / 1.2);
        else if (e.key === "0") this.fit();
        else return;
        e.preventDefault();
      });
    }
    set(data) {
      this.data = data;
      Object.assign(this, layout(data.nodes || [], data.edges || []));
      this.fit();
    }
    fit() {
      if (!this.points.length) {
        this.draw();
        return;
      }
      let minX = Infinity,
        maxX = -Infinity,
        minY = Infinity,
        maxY = -Infinity;
      for (const p of this.points) {
        minX = Math.min(minX, p.x);
        minY = Math.min(minY, p.y);
        maxX = Math.max(maxX, p.x);
        maxY = Math.max(maxY, p.y);
      }
      this.cx = (minX + maxX) / 2;
      this.cy = (minY + maxY) / 2;
      this.zoom = Math.max(
        0.03,
        Math.min(
          7,
          Math.max(1, this.width - Math.max(76, this.width * 0.21)) /
            Math.max(maxX - minX, 35),
          Math.max(1, this.height - Math.max(62, this.height * 0.22)) /
            Math.max(maxY - minY, 35),
        ),
      );
      this.draw();
    }
    magnify(factor, x = this.width / 2, y = this.height / 2) {
      const old = this.zoom;
      this.zoom = Math.max(0.02, Math.min(13, this.zoom * factor));
      this.cx += (x - this.width / 2) * (1 / old - 1 / this.zoom);
      this.cy += (y - this.height / 2) * (1 / old - 1 / this.zoom);
      this.draw();
    }
    screen(p) {
      return [
        (p.x - this.cx) * this.zoom + this.width / 2,
        (p.y - this.cy) * this.zoom + this.height / 2,
      ];
    }
    hit(x, y) {
      let best = null,
        dmin = 19;
      for (const p of this.points) {
        const [px, py] = this.screen(p),
          d = Math.hypot(x - px, y - py);
        if (d < dmin) {
          dmin = d;
          best = p;
        }
      }
      return best;
    }
    pick(id) {
      this.selected = id;
      this.draw();
    }
    draw() {
      const c = this.ctx,
        w = this.width,
        h = this.height;
      const dark = document.documentElement.classList.contains("dark");
      const palette = getComputedStyle(document.documentElement);
      const accent = palette.getPropertyValue("--accent").trim();
      const frame = palette.getPropertyValue("--window").trim();
      const background = palette.getPropertyValue("--grouped").trim();
      const text = palette.getPropertyValue("--ink").trim();
      c.clearRect(0, 0, w, h);
      c.fillStyle = dark ? "#303032" : "#d6d6da";
      for (let x = 8; x < w; x += 20)
        for (let y = 8; y < h; y += 20) c.fillRect(x, y, 1.2, 1.2);
      const coords = this.points.map((p) => this.screen(p)),
        limit = this.points.length < 22 ? 22 : 10;
      this.springs.forEach(([a, b]) => {
        const focus =
          this.points[a].id === this.selected ||
          this.points[b].id === this.selected;
        c.strokeStyle = focus ? accent : dark ? "#626268" : "#b0b0b5";
        c.lineWidth = focus ? 1.6 : 1;
        c.beginPath();
        c.moveTo(...coords[a]);
        c.lineTo(...coords[b]);
        c.stroke();
      });
      const important = [...this.points]
        .sort((a, b) => (b.degree || 0) - (a.degree || 0))
        .slice(0, limit);
      const labels = new Set(important.map((p) => p.id)),
        used = [];
      this.points.forEach((p, i) => {
        const [x, y] = coords[i],
          r = 4 + Math.min(7.5, Math.sqrt(p.degree || 0));
        if (x < -20 || x > w + 20 || y < -20 || y > h + 20) return;
        if (p.id === this.selected) {
          c.beginPath();
          c.arc(x, y, r + 4, 0, Math.PI * 2);
          c.strokeStyle = accent;
          c.lineWidth = 1.4;
          c.stroke();
        }
        c.beginPath();
        c.arc(x, y, r, 0, Math.PI * 2);
        c.fillStyle = colors(p.community);
        c.fill();
        c.strokeStyle = frame;
        c.lineWidth = 1.4;
        c.stroke();
        if (p.id === this.selected || labels.has(p.id)) {
          const title = String(p.label || p.id),
            label = title.length > 27 ? title.slice(0, 26) + "…" : title;
          c.font = "12px system-ui, sans-serif";
          const tw = c.measureText(label).width;
          const lx = Math.max(2, Math.min(w - tw - 2, x - tw / 2)),
            ly = y + r + 12;
          if (
            p.id !== this.selected &&
            used.some(
              (q) =>
                Math.abs(q.y - ly) < 13 &&
                lx < q.x + q.w + 3 &&
                lx + tw > q.x - 3,
            )
          )
            return;
          used.push({ x: lx, y: ly, w: tw });
          c.lineWidth = 3;
          c.strokeStyle = background;
          c.strokeText(label, lx, ly);
          c.fillStyle = text;
          c.fillText(label, lx, ly);
        }
      });
    }
  }
  window.BrainGraph = { GraphCanvas, layout, colors };
})();
