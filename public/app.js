'use strict';
/* Spaccabolla — foto nei post come su Telegram: anteprima e ritaglio prima
   della pubblicazione. Il ritaglio avviene nel browser (canvas, nessuna
   libreria esterna): la foto ritagliata sostituisce il file nel modulo,
   il server continua a verificare formato e dimensione (max 5 MB). */
(function () {
  var MAX_BYTES = 5 * 1024 * 1024;
  var MAX_SOURCE_BYTES = 25 * 1024 * 1024;
  var ASPECTS = [
    { id: 'libero', label: 'Libero', ratio: null },
    { id: '1:1', label: '1:1', ratio: 1 },
    { id: '4:5', label: '4:5', ratio: 4 / 5 },
    { id: '16:9', label: '16:9', ratio: 16 / 9 }
  ];
  var originals = new WeakMap(); // input -> File originale (per ri-ritagliare)

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function readAsDataURL(file) {
    return new Promise(function (resolve, reject) {
      var r = new FileReader();
      r.onload = function () { resolve(r.result); };
      r.onerror = reject;
      r.readAsDataURL(file);
    });
  }
  function setInputFile(input, file) {
    try {
      var dt = new DataTransfer();
      dt.items.add(file);
      input.files = dt.files;
      return true;
    } catch (e) { return false; }
  }

  document.querySelectorAll('input.photo-input[type="file"]').forEach(function (input) {
    var form = input.closest('form');
    var preview = form && form.querySelector('img.photo-preview');
    if (!preview) return;

    // Pulsanti sotto l'anteprima: ritaglia di nuovo / rimuovi
    var tools = el('div', 'photo-tools');
    tools.hidden = true;
    var cropBtn = el('button', 'attach-btn', '✂️ Ritaglia');
    cropBtn.type = 'button';
    var removeBtn = el('button', 'attach-btn remove-photo', '✕ Elimina foto');
    removeBtn.type = 'button';
    var gifNote = el('span', 'muted', 'GIF: ritaglio non disponibile, viene pubblicata com\u2019è.');
    gifNote.hidden = true;
    tools.append(cropBtn, removeBtn, gifNote);
    preview.after(tools);

    function clearPhoto() {
      input.value = '';
      originals.delete(input);
      preview.hidden = true;
      preview.removeAttribute('src');
      tools.hidden = true;
    }
    function showPreview(file) {
      return readAsDataURL(file).then(function (url) {
        preview.src = url;
        preview.hidden = false;
        tools.hidden = false;
        var isGif = file.type === 'image/gif';
        cropBtn.hidden = isGif;
        gifNote.hidden = !isGif;
      });
    }

    removeBtn.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); clearPhoto(); });
    cropBtn.addEventListener('click', function () {
      var orig = originals.get(input) || (input.files && input.files[0]);
      if (orig) openCropper(orig, true);
    });

    input.addEventListener('change', function () {
      var file = input.files && input.files[0];
      if (!file) { clearPhoto(); return; }
      if (file.size > MAX_SOURCE_BYTES) {
        alert('Foto troppo grande: massimo 25 MB prima del ritaglio.');
        clearPhoto();
        return;
      }
      originals.set(input, file);
      if (file.type === 'image/gif') {
        if (file.size > MAX_BYTES) {
          alert('GIF troppo grande: massimo 5 MB.');
          clearPhoto();
          return;
        }
        showPreview(file);
        return;
      }
      openCropper(file, false);
    });

    /* ---------------- Ritagliatore ---------------- */
    function openCropper(file, isRecrop) {
      loadOrientedImage(file).then(function (loaded) {
        buildCropper(file, loaded, isRecrop);
      }).catch(function () {
        // Se il browser non riesce a leggere la foto, ripiega sull'originale
        if (file.size <= MAX_BYTES) { setInputFile(input, file); showPreview(file); }
        else { alert('Non riesco a leggere questa foto. Provane un\u2019altra.'); if (!isRecrop) clearPhoto(); }
      });
    }

    // Rispetta l'orientamento EXIF delle foto del telefono, se supportato
    function loadOrientedImage(file) {
      function fromDataURL() {
        return readAsDataURL(file).then(function (url) {
          return new Promise(function (resolve, reject) {
            var img = new Image();
            img.onload = function () { resolve({ src: url, width: img.naturalWidth, height: img.naturalHeight }); };
            img.onerror = reject;
            img.src = url;
          });
        });
      }
      if (window.createImageBitmap) {
        return createImageBitmap(file, { imageOrientation: 'from-image' }).then(function (bmp) {
          var c = document.createElement('canvas');
          c.width = bmp.width; c.height = bmp.height;
          c.getContext('2d').drawImage(bmp, 0, 0);
          if (bmp.close) bmp.close();
          return { src: c.toDataURL('image/jpeg', 0.92), width: c.width, height: c.height };
        }).catch(fromDataURL);
      }
      return fromDataURL();
    }

    function buildCropper(file, loaded, isRecrop) {
      var iw = loaded.width, ih = loaded.height;
      if (!iw || !ih) { if (!isRecrop) clearPhoto(); return; }

      var overlay = el('div', 'crop-overlay');
      overlay.setAttribute('role', 'dialog');
      overlay.setAttribute('aria-label', 'Ritaglia foto');
      var box = el('div', 'crop-box');
      var head = el('div', 'crop-head');
      head.append(el('b', null, '✂️ Ritaglia foto'),
        el('span', 'muted', 'Trascina gli angoli per ritagliare, come su Telegram'));
      var stage = el('div', 'crop-stage');
      var wrap = el('div', 'crop-wrap');
      var img = el('img', 'crop-full');
      img.src = loaded.src;
      img.alt = '';
      img.draggable = false;
      var rect = el('div', 'crop-rect');
      var grid = el('div', 'crop-grid');
      rect.append(grid);
      var corners = {};
      ['nw', 'ne', 'sw', 'se'].forEach(function (pos) {
        var c = el('div', 'crop-corner ' + pos);
        c.dataset.pos = pos;
        corners[pos] = c;
        rect.append(c);
      });
      wrap.append(img, rect);
      stage.append(wrap);

      var actions = el('div', 'crop-actions');
      var cancelBtn = el('button', 'btn secondary', 'Annulla'); cancelBtn.type = 'button';
      var deleteBtn = el('button', 'btn danger', '✕ Elimina foto'); deleteBtn.type = 'button';
      var originalBtn = el('button', 'btn secondary', 'Usa originale'); originalBtn.type = 'button';
      originalBtn.hidden = file.size > MAX_BYTES;
      var confirmBtn = el('button', 'btn', '✓ Fatto'); confirmBtn.type = 'button';
      actions.append(deleteBtn, cancelBtn, originalBtn, confirmBtn);
      box.append(head, stage, actions);
      overlay.append(box);
      document.body.append(overlay);
      document.body.classList.add('crop-open');

      // Foto intera visibile; riquadro di ritaglio sopra, inizialmente tutto
      var maxW = Math.min(window.innerWidth * 0.92, 560);
      var maxH = Math.min(window.innerHeight * 0.58, 560);
      var scale = Math.min(maxW / iw, maxH / ih);
      var W = Math.round(iw * scale), H = Math.round(ih * scale);
      wrap.style.width = W + 'px';
      wrap.style.height = H + 'px';
      var r = { x: 0, y: 0, w: W, h: H };
      var MIN = 60;
      function layout() {
        r.w = Math.max(MIN, Math.min(W, r.w));
        r.h = Math.max(MIN, Math.min(H, r.h));
        r.x = Math.max(0, Math.min(W - r.w, r.x));
        r.y = Math.max(0, Math.min(H - r.h, r.y));
        rect.style.left = r.x + 'px';
        rect.style.top = r.y + 'px';
        rect.style.width = r.w + 'px';
        rect.style.height = r.h + 'px';
      }
      layout();

      // Trascina il riquadro per spostarlo
      rect.addEventListener('pointerdown', function (e) {
        if (e.target.classList.contains('crop-corner')) return;
        e.preventDefault();
        rect.setPointerCapture(e.pointerId);
        var sx = e.clientX, sy = e.clientY, ox = r.x, oy = r.y;
        function move(ev) { r.x = ox + ev.clientX - sx; r.y = oy + ev.clientY - sy; layout(); }
        function up() {
          rect.removeEventListener('pointermove', move);
          rect.removeEventListener('pointerup', up);
          rect.removeEventListener('pointercancel', up);
        }
        rect.addEventListener('pointermove', move);
        rect.addEventListener('pointerup', up);
        rect.addEventListener('pointercancel', up);
      });

      // Trascina un angolo per allargare/stringere il ritaglio
      Object.keys(corners).forEach(function (pos) {
        var c = corners[pos];
        c.addEventListener('pointerdown', function (e) {
          e.preventDefault();
          e.stopPropagation();
          c.setPointerCapture(e.pointerId);
          var sx = e.clientX, sy = e.clientY;
          var o = { x: r.x, y: r.y, w: r.w, h: r.h };
          function move(ev) {
            var dx = ev.clientX - sx, dy = ev.clientY - sy;
            if (pos.indexOf('e') >= 0) r.w = o.w + dx;
            if (pos.indexOf('s') >= 0) r.h = o.h + dy;
            if (pos.indexOf('w') >= 0) { r.x = o.x + dx; r.w = o.w - dx; }
            if (pos.indexOf('n') >= 0) { r.y = o.y + dy; r.h = o.h - dy; }
            if (r.w < MIN) { if (pos.indexOf('w') >= 0) r.x = o.x + o.w - MIN; r.w = MIN; }
            if (r.h < MIN) { if (pos.indexOf('n') >= 0) r.y = o.y + o.h - MIN; r.h = MIN; }
            layout();
          }
          function up() {
            c.removeEventListener('pointermove', move);
            c.removeEventListener('pointerup', up);
            c.removeEventListener('pointercancel', up);
          }
          c.addEventListener('pointermove', move);
          c.addEventListener('pointerup', up);
          c.addEventListener('pointercancel', up);
        });
      });

      function close() {
        overlay.remove();
        document.body.classList.remove('crop-open');
        document.removeEventListener('keydown', onKey);
      }
      function onKey(e) { if (e.key === 'Escape') cancelBtn.click(); }
      document.addEventListener('keydown', onKey);

      deleteBtn.addEventListener('click', function () { close(); clearPhoto(); });
      cancelBtn.addEventListener('click', function () {
        close();
        if (!isRecrop) clearPhoto();
      });
      originalBtn.addEventListener('click', function () {
        setInputFile(input, file);
        close();
        showPreview(file);
      });
      confirmBtn.addEventListener('click', function () {
        confirmBtn.disabled = true;
        confirmBtn.textContent = 'Ritaglio…';
        cropToFile().then(function (cropped) {
          if (!setInputFile(input, cropped)) throw new Error('set-file');
          close();
          return showPreview(cropped);
        }).catch(function () {
          confirmBtn.disabled = false;
          confirmBtn.textContent = '✓ Fatto';
          alert('Ritaglio non riuscito in questo browser. Puoi usare la foto originale.');
          originalBtn.hidden = file.size > MAX_BYTES;
        });
      });

      function cropToFile() {
        var sx = r.x / scale, sy = r.y / scale;
        var sw = r.w / scale, sh = r.h / scale;
        return new Promise(function (resolve, reject) {
          var src = new Image();
          src.onload = function () {
            var attempts = [
              { max: 1920, q: 0.9 }, { max: 1600, q: 0.82 }, { max: 1280, q: 0.75 }
            ];
            (function attempt(i) {
              var a = attempts[i];
              var k = Math.min(1, a.max / Math.max(sw, sh));
              var c = document.createElement('canvas');
              c.width = Math.max(1, Math.round(sw * k));
              c.height = Math.max(1, Math.round(sh * k));
              var ctx = c.getContext('2d');
              ctx.fillStyle = '#0e1621';
              ctx.fillRect(0, 0, c.width, c.height);
              ctx.drawImage(src, sx, sy, sw, sh, 0, 0, c.width, c.height);
              c.toBlob(function (blob) {
                if (!blob) return reject(new Error('canvas'));
                if (blob.size > MAX_BYTES && i < attempts.length - 1) return attempt(i + 1);
                if (blob.size > MAX_BYTES) return reject(new Error('too-big'));
                var name = (file.name || 'foto').replace(/\.[^.]+$/, '') + '-ritagliata.jpg';
                resolve(new File([blob], name, { type: 'image/jpeg' }));
              }, 'image/jpeg', a.q);
            })(0);
          };
          src.onerror = reject;
          src.src = loaded.src;
        });
      }
    }
  });
})();
