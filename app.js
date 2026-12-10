/* =========================================================
 * 网上口琴 app.js
 * 功能：用键盘“吹”口琴（十孔 / 半音阶两种模式），
 *       内置曲谱试听与跟练。
 * 音色：Web Audio 实时合成模拟口琴音色。
 * ========================================================= */
(function () {
'use strict';

/* ---------- 1. 音符工具 ---------- */
var SEMIS = { C:0, 'C#':1, Db:1, D:2, 'D#':3, Eb:3, E:4, F:5, 'F#':6, Gb:6, G:7, 'G#':8, Ab:8, A:9, 'A#':10, Bb:10, B:11 };
var NAMES = ['C','Db','D','Eb','E','F','Gb','G','Ab','A','Bb','B'];

function noteToMidi(n) {
  var m = /^([A-G][#b]?)(-?\d)$/.exec(n);
  if (!m) return null;
  return 12 * (parseInt(m[2], 10) + 1) + SEMIS[m[1]];
}
function midiToName(midi) {
  return NAMES[((midi % 12) + 12) % 12] + (Math.floor(midi / 12) - 1);
}
/* 简谱（tonic 为主音“1”的 MIDI，默认 C5=72） */
var JIANPU_DEGS = [1,1,2,2,3,4,4,5,5,6,6,7]; // 半音数 -> 音级
function midiToJianpu(midi, tonic) {
  var t = (tonic == null) ? 72 : tonic;
  var rel = midi - t;
  var st = ((rel % 12) + 12) % 12;
  var deg = JIANPU_DEGS[st];
  var oct = Math.floor(rel / 12);          // 高八度 >0
  return { deg: deg, oct: oct };
}

/* ---------- 2. 口琴布局与模式 ---------- */
var BLOW_KEYS = 'QWERTYUIOP';
var DRAW_KEYS = 'ASDFGHJKL;';

var MODES = {
  diatonic: {
    name: '十孔口琴（C调）',
    blow: ['C4','E4','G4','C5','E5','G5','C6','E6','G6','C7'],
    draw: ['D4','G4','B4','D5','F5','A5','B5','D6','F6','A6'],
    drawBend: [2,2,2,2,1,2,0,0,0,0],   // Richter C 调各孔吸气压音最大半音数
    blowBend: [0,0,0,0,0,0,0,1,1,2]   // Richter C 调各孔吹气压音最大半音数
  },
  chromatic: {
    name: '半音阶口琴（C调·12孔）',
    blow: ['C4','E4','G4','C5','C5','E5','G5','C6','C6','E6','G6','C7'],
    draw: ['D4','F4','A4','B4','D5','F5','A5','B5','D6','F6','A6','B6'],
    slideSemis: 1                        // 推键（空格）升半音
  }
};

function getLayout(mode) {
  var m = MODES[mode];
  return { blow: m.blow.map(noteToMidi), draw: m.draw.map(noteToMidi) };
}
/* 找某个音在琴上的位置（吹优先，取最低孔位） */
function findNote(mode, midi) {
  var L = getLayout(mode);
  for (var h = 0; h < L.blow.length; h++) { if (L.blow[h] === midi) return { hole: h, dir: 'blow' }; }
  for (var h2 = 0; h2 < L.draw.length; h2++) { if (L.draw[h2] === midi) return { hole: h2, dir: 'draw' }; }
  return null;
}
function keyLabel(dir, hole) {
  return (dir === 'blow' ? BLOW_KEYS[hole] : DRAW_KEYS[hole]) || '点击';
}
/* 半音阶模式带推键找音：优先不用推键，其次按住推键（+1 半音） */
function findNoteChromatic(midi) {
  var L = getLayout('chromatic');
  for (var h = 0; h < L.blow.length; h++) { if (L.blow[h] === midi) return { hole: h, dir: 'blow', slide: false }; }
  for (var h2 = 0; h2 < L.draw.length; h2++) { if (L.draw[h2] === midi) return { hole: h2, dir: 'draw', slide: false }; }
  for (var h3 = 0; h3 < L.blow.length; h3++) { if (L.blow[h3] === midi - 1) return { hole: h3, dir: 'blow', slide: true }; }
  for (var h4 = 0; h4 < L.draw.length; h4++) { if (L.draw[h4] === midi - 1) return { hole: h4, dir: 'draw', slide: true }; }
  return null;
}

/* ---------- 钢琴（C4–C6 两个八度，25 键）键盘映射 ---------- */
var PIANO_KEYS = {};    // midi -> 按键字母
var PIANO_BY_CODE = {}; // e.code -> midi
(function () {
  var defs = [
    ['Z', 60], ['S', 61], ['X', 62], ['D', 63], ['C', 64], ['V', 65],
    ['G', 66], ['B', 67], ['H', 68], ['N', 69], ['J', 70], ['M', 71],
    ['Q', 72], ['2', 73], ['W', 74], ['3', 75], ['E', 76], ['R', 77],
    ['5', 78], ['T', 79], ['6', 80], ['Y', 81], ['7', 82], ['U', 83], ['I', 84]
  ];
  defs.forEach(function (d) {
    PIANO_KEYS[d[1]] = d[0];
    var code = (d[0] >= '0' && d[0] <= '9') ? 'Digit' + d[0] : 'Key' + d[0];
    PIANO_BY_CODE[code] = d[1];
  });
})();
function pianoKeyFor(midi) { return PIANO_KEYS[midi] || null; }

/* ---------- 3. 音色引擎 ---------- */
var AudioEngine = {
  ctx: null, bus: null, master: null, noiseBuf: null,
  tremolo: false, volume: 0.7,
  held: new Map(),          // keyId -> voice 信息
  demoVoices: [],           // 自动试听的声音
  seq: 0,

  ensure: function () {
    if (this.ctx) {
      return;
    }
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    var ctx = this.ctx = new AC();
    this.bus = ctx.createGain();
    var comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -18; comp.knee.value = 22; comp.ratio.value = 3;
    comp.attack.value = 0.003; comp.release.value = 0.25;
    var reverb = ctx.createConvolver();
    reverb.buffer = this._makeIR(1.7, 2.6);
    var wet = ctx.createGain(); wet.gain.value = 0.16;
    this.master = ctx.createGain();
    this._applyVolume();
    this.bus.connect(comp);
    comp.connect(this.master);
    this.bus.connect(wet);
    wet.connect(reverb);
    reverb.connect(this.master);
    this.master.connect(ctx.destination);
    // 气声噪声缓冲（吹气声）
    var len = Math.floor(ctx.sampleRate * 0.12);
    this.noiseBuf = ctx.createBuffer(1, len, ctx.sampleRate);
    var d = this.noiseBuf.getChannelData(0);
    for (var i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
  },

  /* iOS Safari 要求从真实用户手势中创建并恢复 AudioContext。 */
  unlockFromGesture: function () {
    this.ensure();
    var ctx = this.ctx;
    if (!ctx) return Promise.reject(new Error('Web Audio is unavailable'));
    try {
      // 轻量静音源让较旧的 iOS Safari 也能把首次触摸识别为音频解锁。
      var src = ctx.createBufferSource();
      var silent = ctx.createBuffer(1, 1, ctx.sampleRate);
      var mute = ctx.createGain();
      mute.gain.value = 0;
      src.buffer = silent;
      src.connect(mute);
      mute.connect(ctx.destination);
      src.start(0);
      src.onended = function () { try { src.disconnect(); mute.disconnect(); } catch (e) {} };
    } catch (e) {}
    if (ctx.state === 'suspended') return ctx.resume();
    return Promise.resolve();
  },

  _makeIR: function (seconds, decay) {
    var ctx = this.ctx;
    var len = Math.floor(ctx.sampleRate * seconds);
    var buf = ctx.createBuffer(2, len, ctx.sampleRate);
    var max = 0;
    for (var c = 0; c < 2; c++) {
      var data = buf.getChannelData(c);
      for (var i = 0; i < len; i++) {
        var t = i / ctx.sampleRate;
        var v = (Math.random() * 2 - 1) * Math.pow(1 - t / seconds, decay);
        data[i] = v;
        if (Math.abs(v) > max) max = Math.abs(v);
      }
    }
    for (var c2 = 0; c2 < 2; c2++) {
      var d2 = buf.getChannelData(c2);
      for (var j = 0; j < len; j++) d2[j] = d2[j] / max * 0.8;
    }
    return buf;
  },

  _applyVolume: function () {
    if (this.master) {
      var v = Math.max(0.0001, this.volume);
      this.master.gain.setTargetAtTime(v * v * 1.4, this.ctx.currentTime, 0.02);
    }
  },
  setVolume: function (v) { this.volume = v; this._applyVolume(); },

  /* 播放一个音。opts: {midi, dir, instrument, startT, dur, velocity} */
  play: function (midi, opts) {
    if (opts && opts.instrument === 'piano') return this.playPiano(midi, opts);
    this.ensure();
    if (!this.ctx) return null;
    var ctx = this.ctx;
    var dir = opts.dir || 'blow';
    var t = (opts.startT != null) ? opts.startT : ctx.currentTime;
    var dur = opts.dur;
    var vel = Math.min(1, Math.max(0.15, opts.velocity || 0.85));
    var f = 440 * Math.pow(2, (midi - 69) / 12);

    var voice = { midi: midi, dir: dir, parts: [], ratio: 1, base: f, stopT: Infinity };
    var gGain = ctx.createGain();

    // 泛音列（口琴簧片的明亮音色）
    var pGains = dir === 'draw'
      ? [1, 0.48, 0.23, 0.12, 0.075, 0.045, 0.025, 0.014]
      : [1, 0.42, 0.20, 0.11, 0.065, 0.038, 0.022, 0.012];
    for (var i = 0; i < 8; i++) {
      var osc = ctx.createOscillator();
      osc.type = i === 0 ? 'triangle' : 'sine';
      osc.frequency.setValueAtTime(f * (i + 1) * 0.994, t);
      osc.frequency.linearRampToValueAtTime(f * (i + 1), t + 0.03);
      osc.detune.value = (Math.random() * 2 - 1) * 3;
      var pg = ctx.createGain();
      pg.gain.value = pGains[i];
      osc.connect(pg);
      pg.connect(gGain);
      osc.start(t);
      voice.parts.push({ osc: osc, base: f * (i + 1) });
    }
    // 锯齿层：增加“簧片感”
    var saw = ctx.createOscillator();
    saw.type = 'sawtooth';
    saw.frequency.setValueAtTime(f * 0.994, t);
    saw.frequency.linearRampToValueAtTime(f, t + 0.03);
    var lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 3400;
    var sg = ctx.createGain(); sg.gain.value = dir === 'draw' ? 0.035 : 0.025;
    saw.connect(lp); lp.connect(sg); sg.connect(gGain);
    saw.start(t);
    voice.parts.push({ osc: saw, base: f });

    // 起音“气声”
    if (this.noiseBuf) {
      var nSrc = ctx.createBufferSource();
      nSrc.buffer = this.noiseBuf;
      var bp = ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 3000; bp.Q.value = 0.8;
      var ng = ctx.createGain();
      ng.gain.setValueAtTime(dir === 'draw' ? 0.15 : 0.22, t);
      ng.gain.exponentialRampToValueAtTime(0.001, t + 0.07);
      nSrc.connect(bp); bp.connect(ng); ng.connect(gGain);
      nSrc.start(t);
      voice.parts.push({ src: nSrc });
    }

    // 揉音（轻微颤音）
    var lfo = ctx.createOscillator(); lfo.frequency.value = 5.3;
    var lfoG = ctx.createGain();
    lfoG.gain.setValueAtTime(0, t);
    lfoG.gain.linearRampToValueAtTime(5, t + 0.18);
    lfo.connect(lfoG); lfo.start(t);
    for (var k = 0; k < voice.parts.length; k++) {
      if (voice.parts[k].osc) lfoG.connect(voice.parts[k].osc.detune);
    }

    // 振幅包络
    gGain.gain.setValueAtTime(0.0001, t);
    gGain.gain.linearRampToValueAtTime(vel * 0.9, t + 0.012);
    gGain.gain.setTargetAtTime(vel * 0.8, t + 0.02, 0.05);

    // 复音口琴颤音（可选）
    var amp = gGain;
    if (this.tremolo) {
      var tremG = ctx.createGain(); tremG.gain.value = 1;
      var tremOsc = ctx.createOscillator(); tremOsc.frequency.value = 6.8 + Math.random() * 0.8;
      var depth = ctx.createGain(); depth.gain.value = 0.16;
      tremOsc.connect(depth); depth.connect(tremG.gain);
      tremOsc.start(t);
      gGain.connect(tremG); tremG.connect(this.bus);
      amp = tremG;
      voice.tremOsc = tremOsc;
    } else {
      gGain.connect(this.bus);
    }
    voice.gain = gGain;
    voice.amp = amp;
    voice.endAt = dur != null ? t + dur : Infinity;

    // 预设结束时间（试听用）
    if (dur != null) {
      var end = t + dur;
      gGain.gain.setValueAtTime(vel * 0.8, Math.max(t + 0.02, end - 0.08));
      gGain.gain.setTargetAtTime(0, end, 0.045);
      voice.stopT = end + 0.5;
    }

    var self = this;
    voice.release = function (at) {
      var t2 = at != null ? at : self.ctx.currentTime;
      if (t2 >= voice.stopT) return;
      voice.stopT = t2 + 0.05;
      try {
        gGain.gain.cancelScheduledValues(t2);
        gGain.gain.setValueAtTime(Math.max(0.0001, gGain.gain.value), t2);
        gGain.gain.setTargetAtTime(0, t2, 0.03);
      } catch (e) {}
      for (var i2 = 0; i2 < voice.parts.length; i2++) {
        var p = voice.parts[i2];
        try { (p.osc || p.src).stop(t2 + 0.4); } catch (e2) {}
      }
    };
    voice.stopAll = function () {
      for (var i3 = 0; i3 < voice.parts.length; i3++) {
        var p2 = voice.parts[i3];
        try { (p2.osc || p2.src).stop(); } catch (e) {}
      }
      try { voice.amp.disconnect(); } catch (e) {}
      try { voice.gain.disconnect(); } catch (e) {}
    };
    /* 压音 / 推键：把音高滑向 ratio（1 = 原音高） */
    voice.glideTo = function (ratio, glide) {
      var g = glide || 0.22;
      var now = self.ctx.currentTime;
      for (var i4 = 0; i4 < voice.parts.length; i4++) {
        var p3 = voice.parts[i4];
        if (!p3.osc) continue;
        try {
          p3.osc.frequency.cancelScheduledValues(now);
          p3.osc.frequency.setValueAtTime(p3.osc.frequency.value, now);
          p3.osc.frequency.linearRampToValueAtTime(p3.base * ratio, now + g);
        } catch (e) {}
      }
      voice.ratio = ratio;
    };
    return voice;
  },

  /* 钢琴音色：非谐泛音 + 快起音 + 自然衰减 */
  playPiano: function (midi, opts) {
    this.ensure();
    if (!this.ctx) return null;
    var ctx = this.ctx;
    var t = (opts.startT != null) ? opts.startT : ctx.currentTime;
    var dur = opts.dur;
    var vel = Math.min(1, Math.max(0.15, opts.velocity || 0.85));
    var f = 440 * Math.pow(2, (midi - 69) / 12);

    var voice = { midi: midi, dir: 'blow', instrument: 'piano', parts: [], stopT: Infinity };
    var gGain = ctx.createGain();
    var pGains = [1, 0.38, 0.17, 0.085, 0.045, 0.024, 0.013, 0.007];
    for (var i = 0; i < 8; i++) {
      var n = i + 1;
      var fn = f * n * (1 + 0.0004 * n * n);   // 轻微非谐性，更像钢弦
      var osc = ctx.createOscillator();
      osc.type = 'triangle';
      osc.frequency.value = fn;
      var pg = ctx.createGain();
      pg.gain.setValueAtTime(pGains[i] * vel, t);
      pg.gain.exponentialRampToValueAtTime(Math.max(0.0001, pGains[i] * vel * (i < 2 ? 0.22 : 0.08)), t + (i < 2 ? 1.8 : 0.75));
      osc.connect(pg);
      pg.connect(gGain);
      osc.start(t);
      voice.parts.push({ osc: osc, base: fn });
    }
    // 击键噪声（很轻）
    if (this.noiseBuf) {
      var nSrc = ctx.createBufferSource();
      nSrc.buffer = this.noiseBuf;
      var hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 1800;
      var ng = ctx.createGain();
      ng.gain.setValueAtTime(vel * 0.05, t);
      ng.gain.exponentialRampToValueAtTime(0.001, t + 0.03);
      nSrc.connect(hp); hp.connect(ng); ng.connect(gGain);
      nSrc.start(t);
      voice.parts.push({ src: nSrc });
    }

    // 包络：快起音 + 指数自然衰减
    gGain.gain.setValueAtTime(0.0001, t);
    gGain.gain.linearRampToValueAtTime(vel * 0.95, t + 0.006);
    gGain.gain.exponentialRampToValueAtTime(0.0001, t + 2.6);
    if (dur != null) {
      var end = t + dur;
      gGain.gain.setTargetAtTime(0, end, 0.05);
      voice.stopT = end + 0.5;
    } else {
      voice.stopT = Infinity;   // 按住时自然衰减，松键才停
    }
    gGain.connect(this.bus);
    voice.gain = gGain;
    voice.amp = gGain;

    var self = this;
    voice.release = function (at) {
      var t2 = at != null ? at : self.ctx.currentTime;
      if (t2 >= voice.stopT) return;
      voice.stopT = t2 + 0.05;
      try {
        gGain.gain.cancelScheduledValues(t2);
        gGain.gain.setValueAtTime(Math.max(0.0001, gGain.gain.value), t2);
        gGain.gain.setTargetAtTime(0, t2, 0.04);
      } catch (e) {}
      for (var i2 = 0; i2 < voice.parts.length; i2++) {
        var p = voice.parts[i2];
        try { (p.osc || p.src).stop(t2 + 0.3); } catch (e2) {}
      }
    };
    voice.stopAll = function () {
      for (var i3 = 0; i3 < voice.parts.length; i3++) {
        var p2 = voice.parts[i3];
        try { (p2.osc || p2.src).stop(); } catch (e) {}
      }
      try { voice.amp.disconnect(); } catch (e) {}
      try { voice.gain.disconnect(); } catch (e) {}
    };
    voice.glideTo = function () {};
    return voice;
  },

  releaseAll: function () {
    this.held.forEach(function (v) { v.release(); });
    this.held.clear();
  },
  stopDemo: function () {
    for (var i = 0; i < this.demoVoices.length; i++) {
      try { this.demoVoices[i].stopAll(); } catch (e) {}
    }
    this.demoVoices = [];
  }
};

/* ---------- 4. 状态 ---------- */
var mode = 'diatonic';
var instrument = 'harp';   // 'harp' 口琴 | 'piano' 钢琴
var shiftDown = false, spaceDown = false, bendBtnDown = false;
var currentSong = null, demoTimeouts = [], practicing = false, practiceIndex = 0, practiceTotal = 0;
var songKeySemis = 0;   // 曲谱移调（0=C调；-7=F调跟原曲）

/* ---------- 5. 曲谱数据（已移调至 C 调，C5=1，供 C 调口琴直接吹） ---------- */
var SONGS = [
  {
    id: 'twinkle',
    name: '小星星',
    bpm: 96,
    meta: '入门 · 童谣',
    phrases: [
      { lyric: '', notes: [['C5',1],['C5',1],['G5',1],['G5',1],['A5',1],['A5',1],['G5',2]] },
      { lyric: '', notes: [['F5',1],['F5',1],['E5',1],['E5',1],['D5',1],['D5',1],['C5',2]] },
      { lyric: '', notes: [['G5',1],['G5',1],['F5',1],['F5',1],['E5',1],['E5',1],['D5',2]] },
      { lyric: '', notes: [['G5',1],['G5',1],['F5',1],['F5',1],['E5',1],['E5',1],['D5',2]] },
      { lyric: '', notes: [['C5',1],['C5',1],['G5',1],['G5',1],['A5',1],['A5',1],['G5',2]] },
      { lyric: '', notes: [['F5',1],['F5',1],['E5',1],['E5',1],['D5',1],['D5',1],['C5',3]] }
    ]
  },
  {
    id: 'ode',
    name: '欢乐颂',
    bpm: 112,
    meta: '入门 · 贝多芬',
    phrases: [
      { lyric: '', notes: [['E5',1],['E5',1],['F5',1],['G5',1]] },
      { lyric: '', notes: [['G5',1],['F5',1],['E5',1],['D5',1]] },
      { lyric: '', notes: [['C5',1],['C5',1],['D5',1],['E5',1]] },
      { lyric: '', notes: [['E5',1.5],['D5',0.5],['D5',2]] },
      { lyric: '', notes: [['E5',1],['E5',1],['F5',1],['G5',1]] },
      { lyric: '', notes: [['G5',1],['F5',1],['E5',1],['D5',1]] },
      { lyric: '', notes: [['C5',1],['C5',1],['D5',1],['E5',1]] },
      { lyric: '', notes: [['D5',1.5],['C5',0.5],['C5',3]] }
    ]
  },
  {
    id: 'wozai',
    name: '我只在乎你（选段）',
    bpm: 70,
    meta: '邓丽君 · 主歌+副歌 · 原曲F调 ♩≈70',
    audio: '我只在乎你 口琴版 - 那年秋天的梦幻.mp3',
    transposeOptions: [
      { label: 'C调 · 适合本琴', semis: 0 },
      { label: 'F调 · 原曲同调（半音阶）', semis: -7 }
    ],
    phrases: [
      { lyric: '如果没有遇见你', notes: [['E5',0.5],['E5',0.5],['E5',0.5],['D5',0.5],['E5',1],['G5',0.5],['G5',0.5],['G5',2]] },
      { lyric: '我将会是在哪里', notes: [['A5',0.5],['A5',0.5],['A5',0.5],['G5',0.5],['E5',1],['A5',0.5],['G5',0.5],['G5',2]] },
      { lyric: '日子过得怎么样', notes: [['C5',0.5],['C5',0.5],['C5',0.5],['A5',0.5],['C5',1],['G5',1],['G5',2]] },
      { lyric: '人生是否要珍惜', notes: [['A5',0.5],['A5',0.5],['A5',0.5],['C6',1],['C6',1],['B5',1],['A5',0.5],['G5',0.5],['A5',2]] },
      { lyric: '任时光匆匆流去', notes: [['D5',0.5],['G5',1],['C6',1],['D5',1],['E5',1],['D5',1],['C6',0.5],['B5',0.5]] },
      { lyric: '我只在乎你', notes: [['C6',1],['D5',1],['E5',1],['F5',1],['E5',1],['D5',2]] },
      { lyric: '心甘情愿感染你的气息', notes: [['C6',1],['A5',0.5],['A5',0.5],['D5',1],['C6',1],['F5',1],['F5',1],['E5',1],['D5',1],['C6',1],['D5',2]] },
      { lyric: '人生几何能够得到知己', notes: [['A5',1],['G5',1],['A5',1],['C6',1],['C6',1],['D5',1],['E5',1],['C6',0.5],['A5',1],['C6',1],['D5',3]] }
    ]
  }
];

/* ---------- 6. UI ---------- */
var $ = function (id) { return document.getElementById(id); };
var harpEl, pianoEl, sheetEl, cardsEl, hudEl, progressEl, nowPlayingEl, pianoNowPlayingEl;
var audioUnlocking = false;

function initUI() {
  harpEl = $('harp'); pianoEl = $('piano'); sheetEl = $('sheet'); cardsEl = $('songCards');
  hudEl = $('practiceHud'); progressEl = $('progress');
  nowPlayingEl = $('nowPlaying'); pianoNowPlayingEl = $('pianoNowPlaying');

  // 主题与每日一言
  var themes = ['light', 'dark', 'dream'];
  var quotes = [
    ['愿你心里有光，手边有琴，日子有回响。', '原创 · 音悦小屋'],
    ['喜欢的旋律，要留给喜欢的人听。', '原创 · 音悦小屋'],
    ['生活偶尔跑调，也可以慢慢弹回温柔。', '原创 · 音悦小屋'],
    ['把想念吹成一段旋律，风会替你送达。', '原创 · 音悦小屋'],
    ['愿每一次按下琴键，都离快乐近一点。', '原创 · 音悦小屋'],
    ['星光落进琴声里，夜晚便有了形状。', '原创 · 音悦小屋'],
    ['心动像一段前奏，轻轻响起，就不想错过。', '原创 · 音悦小屋'],
    ['不必急着抵达，沿途的旋律也值得收藏。', '原创 · 音悦小屋'],
    ['和你分享的每个音符，都比独奏更动听。', '原创 · 音悦小屋'],
    ['今天也要温柔一点，像月光落在琴键上。', '原创 · 音悦小屋'],
    ['音乐替说不出口的话，找到了一种声音。', '原创 · 音悦小屋'],
    ['愿你所爱之事，都有轻快的节拍。', '原创 · 音悦小屋']
  ];
  var activeQuote = -1;
  function showQuote(index) {
    if (index < 0) index = Math.floor(Math.random() * quotes.length);
    if (quotes.length > 1 && index === activeQuote) index = (index + 1 + Math.floor(Math.random() * (quotes.length - 1))) % quotes.length;
    activeQuote = index;
    $('dailyQuote').textContent = '“' + quotes[index][0] + '”';
    $('quoteAuthor').textContent = '— ' + quotes[index][1];
  }
  function setTheme(theme) {
    if (themes.indexOf(theme) === -1) theme = 'light';
    document.body.setAttribute('data-theme', theme);
    Array.prototype.forEach.call(document.querySelectorAll('.theme-btn'), function (btn) {
      var selected = btn.getAttribute('data-theme-choice') === theme;
      btn.classList.toggle('active', selected);
      btn.setAttribute('aria-pressed', selected ? 'true' : 'false');
    });
    try { localStorage.setItem('hk_theme', theme); } catch (e) {}
  }
  var savedTheme = 'light';
  try { savedTheme = localStorage.getItem('hk_theme') || 'light'; } catch (e) {}
  setTheme(savedTheme);
  showQuote(-1);
  Array.prototype.forEach.call(document.querySelectorAll('.theme-btn'), function (btn) {
    btn.addEventListener('click', function () { setTheme(btn.getAttribute('data-theme-choice')); });
  });
  $('refreshQuote').addEventListener('click', function () { showQuote(-1); });

  // 恢复偏好
  try {
    if (localStorage.getItem('hk_mode') === 'chromatic') mode = 'chromatic';
    if (localStorage.getItem('hk_inst') === 'piano') instrument = 'piano';
    var v = parseFloat(localStorage.getItem('hk_vol'));
    if (!isNaN(v)) AudioEngine.volume = Math.max(0, Math.min(1, v));
    if (localStorage.getItem('hk_trem') === '1') AudioEngine.tremolo = true;
  } catch (e) {}

  buildHarp();
  buildPiano();
  buildSongCards();
  renderSheet();
  updateModeUI();
  updateControlsUI();
  updateInstrumentUI();

  // 模式切换
  Array.prototype.forEach.call(document.querySelectorAll('.mode-btn'), function (btn) {
    btn.addEventListener('click', function () {
      mode = btn.getAttribute('data-mode');
      stopDemo();
      releaseAllNotes();
      buildHarp();
      renderSheet();
      updateModeUI();
      try { localStorage.setItem('hk_mode', mode); } catch (e) {}
    });
  });

  // 乐器切换（口琴 / 钢琴）
  Array.prototype.forEach.call(document.querySelectorAll('.inst-btn'), function (btn) {
    btn.addEventListener('click', function () {
      instrument = btn.getAttribute('data-inst');
      stopDemo();
      stopPractice();
      releaseAllNotes();
      bendBtnDown = false;
      updateInstrumentUI();
      renderSheet();
      try { localStorage.setItem('hk_inst', instrument); } catch (e) {}
    });
  });

  // 颤音
  $('tremolo').addEventListener('change', function (e) {
    AudioEngine.tremolo = e.target.checked;
    try { localStorage.setItem('hk_trem', e.target.checked ? '1' : '0'); } catch (e2) {}
  });
  // 音量
  $('volume').addEventListener('input', function (e) {
    AudioEngine.setVolume(parseInt(e.target.value, 10) / 100);
    try { localStorage.setItem('hk_vol', String(parseInt(e.target.value, 10) / 100)); } catch (e2) {}
  });

  // 触屏“压音/推键”按钮
  var bendBtn = $('bendBtn');
  function btnDown() {
    bendBtnDown = true; bendBtn.classList.add('holding'); applyMods();
  }
  function btnUp() {
    bendBtnDown = false; bendBtn.classList.remove('holding'); applyMods();
  }
  bendBtn.addEventListener('pointerdown', function (e) { e.preventDefault(); btnDown(); });
  bendBtn.addEventListener('pointerup', btnUp);
  bendBtn.addEventListener('pointercancel', btnUp);
  bendBtn.addEventListener('pointerleave', btnUp);

  // 指针（鼠标/触屏）点孔，滑动 = 滑音
  var harpPressed = false, lastPtrId = null;
  harpEl.addEventListener('pointerdown', function (e) {
    var cell = e.target.closest ? e.target.closest('.cell') : null;
    if (!cell) return;
    e.preventDefault();
    if (harpEl.setPointerCapture) { try { harpEl.setPointerCapture(e.pointerId); } catch (err) {} }
    harpPressed = true;
    ensureAudio();
    var hole = parseInt(cell.getAttribute('data-hole'), 10);
    var dir = cell.getAttribute('data-dir');
    lastPtrId = 'ptr:' + hole + ':' + dir;
    startNote(hole, dir, lastPtrId);
  });
  harpEl.addEventListener('pointerup', function (e) {
    var cell = e.target.closest ? e.target.closest('.cell') : null;
    if (!cell) return;
    var hole = parseInt(cell.getAttribute('data-hole'), 10);
    var dir = cell.getAttribute('data-dir');
    releaseNote('ptr:' + hole + ':' + dir);
    lastPtrId = null;
  });
  harpEl.addEventListener('pointercancel', function () { releasePointerNotes(); harpPressed = false; });
  harpEl.addEventListener('pointermove', function (e) {
    if (!harpPressed) return;
    var cell = e.target.closest ? e.target.closest('.cell') : null;
    if (!cell) return;
    var hole = parseInt(cell.getAttribute('data-hole'), 10);
    var dir = cell.getAttribute('data-dir');
    var id = 'ptr:' + hole + ':' + dir;
    if (id !== lastPtrId) {
      if (lastPtrId) releaseNote(lastPtrId);
      lastPtrId = id;
      startNote(hole, dir, id);
    }
  });
  window.addEventListener('pointerup', function () { releasePointerNotes(); harpPressed = false; lastPtrId = null; });
  window.addEventListener('pointercancel', function () { releasePointerNotes(); harpPressed = false; lastPtrId = null; });

  // 钢琴：点键 / 滑键
  var pianoPressed = false, lastPianoId = null;
  pianoEl.addEventListener('pointerdown', function (e) {
    var k = e.target.closest ? e.target.closest('.pkey') : null;
    if (!k) return;
    e.preventDefault();
    if (pianoEl.setPointerCapture) { try { pianoEl.setPointerCapture(e.pointerId); } catch (err) {} }
    pianoPressed = true;
    ensureAudio();
    var midi = parseInt(k.getAttribute('data-midi'), 10);
    lastPianoId = 'ptr:' + midi;
    startNotePiano(midi, lastPianoId);
  });
  pianoEl.addEventListener('pointerup', function (e) {
    var k = e.target.closest ? e.target.closest('.pkey') : null;
    if (!k) return;
    releaseNote('ptr:' + parseInt(k.getAttribute('data-midi'), 10));
    lastPianoId = null;
  });
  pianoEl.addEventListener('pointercancel', function () { releasePointerNotes(); pianoPressed = false; lastPianoId = null; });
  pianoEl.addEventListener('pointermove', function (e) {
    if (!pianoPressed) return;
    var k = e.target.closest ? e.target.closest('.pkey') : null;
    if (!k) return;
    var midi = parseInt(k.getAttribute('data-midi'), 10);
    var id = 'ptr:' + midi;
    if (id !== lastPianoId) {
      if (lastPianoId) releaseNote(lastPianoId);
      lastPianoId = id;
      startNotePiano(midi, id);
    }
  });

  // 键盘
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);
  window.addEventListener('blur', function () { releaseAllNotes(); shiftDown = spaceDown = false; });
  document.addEventListener('visibilitychange', function () { if (document.hidden) { releaseAllNotes(); stopDemo(); } });

  $('practiceReset').addEventListener('click', function () { startPractice(); });

  // 调性切换
  $('keySelect').addEventListener('click', function (e) {
    var b = e.target.closest ? e.target.closest('.key-btn') : null;
    if (!b) return;
    songKeySemis = parseInt(b.getAttribute('data-semis'), 10);
    stopDemo();
    stopPractice();
    renderSheet();
  });

  // 原曲播放器
  var player = $('audioPlayer');
  player.addEventListener('play', function () { stopDemo(); });
  player.addEventListener('loadedmetadata', function () {
    player.style.display = '';
    $('audioHint').textContent = '';
  });
  player.addEventListener('error', function () {
    if (currentSong && currentSong.audio && !audioFallbackTried) {
      audioFallbackTried = true;
      player.src = encodeURI('../' + currentSong.audio);
      return;
    }
    player.style.display = 'none';
    $('audioHint').textContent = '原曲音频无法加载。请确认文件存在且已获授权；不要把未获授权的录音上传到公开网站。';
  });
}

function updateModeUI() {
  var btns = document.querySelectorAll('.mode-btn');
  Array.prototype.forEach.call(btns, function (b) {
    b.classList.toggle('active', b.getAttribute('data-mode') === mode);
  });
  $('modeHint').innerHTML = mode === 'diatonic'
    ? '按住 <kbd>Shift</kbd> 压音（蓝调弯音）'
    : '12孔半音阶：按住 <kbd>空格</kbd> 推键升半音';
}
function updateControlsUI() {
  $('tremolo').checked = AudioEngine.tremolo;
  $('volume').value = Math.round(AudioEngine.volume * 100);
}
function updateInstrumentUI() {
  var isPiano = instrument === 'piano';
  Array.prototype.forEach.call(document.querySelectorAll('.inst-btn'), function (b) {
    b.classList.toggle('active', b.getAttribute('data-inst') === instrument);
    b.classList.toggle('piano', b.getAttribute('data-inst') === 'piano');
  });
  $('harpSubModes').hidden = isPiano;
  $('harpPanel').hidden = isPiano;
  $('pianoPanel').hidden = !isPiano;
  $('harpKeysHelp').hidden = isPiano;
  $('pianoKeysHelp').hidden = !isPiano;
  $('tremoloWrap').hidden = isPiano;
  $('bendBtn').hidden = isPiano;
  if (isPiano) $('bendBtn').classList.remove('holding');
}

/* 建口琴孔 */
function buildHarp() {
  var L = getLayout(mode);
  harpEl.style.gridTemplateColumns = 'repeat(' + L.blow.length + ', minmax(0, 1fr))';
  var html = '';
  for (var h = 0; h < L.blow.length; h++) {
    html += '<div class="hole" id="hole' + h + '">'
      + '<div class="cell blow" data-hole="' + h + '" data-dir="blow">'
      + '<span class="note">' + midiToName(L.blow[h]) + '</span>'
      + '<span class="key">' + (BLOW_KEYS[h] || '点击') + ' 吹</span>'
      + '</div>'
      + '<div class="cell draw" data-hole="' + h + '" data-dir="draw">'
      + '<span class="note">' + midiToName(L.draw[h]) + '</span>'
      + '<span class="key">' + (DRAW_KEYS[h] || '点击') + ' 吸</span>'
      + '</div>'
      + '</div>';
  }
  harpEl.innerHTML = html;
}

/* 建标准 88 键钢琴（A0–C8）。电脑键盘仍映射 C4–C6，其他琴键可点击演奏。 */
function buildPiano() {
  var whites = [], blacks = [];
  for (var midi = 21; midi <= 108; midi++) {
    var pc = midi % 12;
    if (pc === 1 || pc === 3 || pc === 6 || pc === 8 || pc === 10) blacks.push(midi);
    else whites.push(midi);
  }
  var html = '';
  whites.forEach(function (m) {
    var key = pianoKeyFor(m);
    html += '<div class="pkey white" data-midi="' + m + '" aria-label="' + midiToName(m) + (key ? '，键盘 ' + key : '') + '" title="' + midiToName(m) + (key ? ' · ' + key : '') + '"><span class="lbl">' + midiToName(m) + (key ? ' · ' + key : '') + '</span></div>';
  });
  pianoEl.innerHTML = html;
  blacks.forEach(function (m) {
    var whitesBefore = whites.filter(function (w) { return w < m; }).length;
    var leftPct = (whitesBefore / whites.length) * 100;
    var el = document.createElement('div');
    el.className = 'pkey black';
    el.setAttribute('data-midi', m);
    el.setAttribute('aria-label', midiToName(m) + (key ? '，键盘 ' + key : ''));
    el.title = midiToName(m) + (key ? ' · ' + key : '');
    el.style.left = leftPct + '%';
    var key = pianoKeyFor(m);
    el.innerHTML = '<span class="lbl">' + midiToName(m) + (key ? ' · ' + key : '') + '</span>';
    pianoEl.appendChild(el);
  });
}

/* 曲谱卡片 */
function buildSongCards() {
  var html = '';
  SONGS.forEach(function (s) {
    html += '<div class="song-card" data-id="' + s.id + '">'
      + '<div class="name">' + s.name + '</div>'
      + '<div class="meta">' + s.meta + ' · ♩=' + s.bpm + '</div>'
      + '<div class="btns">'
      + '<button class="btn-demo" data-act="demo">▶ 试听</button>'
      + '<button class="btn-practice" data-act="practice">🎯 跟练</button>'
      + '</div></div>';
  });
  cardsEl.innerHTML = html;
  cardsEl.addEventListener('click', function (e) {
    var btn = e.target.closest ? e.target.closest('button[data-act]') : null;
    var card = e.target.closest ? e.target.closest('.song-card') : null;
    if (!card) return;
    var id = card.getAttribute('data-id');
    var song = SONGS.filter(function (s) { return s.id === id; })[0];
    if (!song) return;
    selectCard(id);
    if (btn) {
      if (btn.getAttribute('data-act') === 'demo') toggleDemo(song, btn);
      else startPractice(song);
    } else {
      if (currentSong !== song) songKeySemis = 0;
      currentSong = song;
      renderSheet();
    }
  });
}

function selectCard(id) {
  Array.prototype.forEach.call(cardsEl.querySelectorAll('.song-card'), function (c) {
    c.classList.toggle('selected', c.getAttribute('data-id') === id);
  });
}

/* 渲染曲谱（按当前模式和调性给出孔位和按键） */
function renderSheet() {
  if (!sheetEl) return;
  if (!currentSong) {
    sheetEl.innerHTML = '<div class="tiny" style="align-self:center;color:var(--muted)">↑ 先选一首歌</div>';
    renderKeySelect();
    updateAudio();
    return;
  }
  var tonic = 72 + songKeySemis;
  var html = '';
  var flat = [];
  var gapCount = 0;
  currentSong.phrases.forEach(function (ph) {
    html += '<div class="phrase">';
    if (ph.lyric) html += '<div style="flex-basis:100%;font-size:13px;color:var(--muted);margin-bottom:2px">' + ph.lyric + '</div>';
    ph.notes.forEach(function (n) {
      var midi = noteToMidi(n[0]) + songKeySemis;
      var jp = midiToJianpu(midi, tonic);
      var dot = jp.oct > 0 ? '<span class="dot">˙</span>' : (jp.oct < 0 ? '<span class="dot">.</span>' : '');
      var info;
      if (instrument === 'piano') {
        var pk = pianoKeyFor(midi);
        info = pk
          ? '<span class="pn">按 ' + pk + '</span>'
          : '<span style="color:#ff9d9d">超范围</span>';
      } else {
        var pos = (mode === 'chromatic') ? findNoteChromatic(midi) : findNote(mode, midi);
        if (pos) {
          var cls = pos.dir === 'blow' ? 'bl' : 'dr';
          var dirTxt = pos.dir === 'blow' ? '吹' : '吸';
          info = '<span class="' + cls + '">' + dirTxt + '·' + (pos.hole + 1) + '孔·' + keyLabel(pos.dir, pos.hole) + '</span>'
            + (pos.slide ? '<br><span style="color:#ffd166">＋推键</span>' : '');
        } else {
          gapCount++;
          info = '<span style="color:#ff9d9d">无此音</span>';
        }
      }
      html += '<div class="chip" data-midi="' + midi + '">'
        + '<div class="jp">' + jp.deg + dot + '</div>'
        + '<div class="info">' + midiToName(midi) + '<br>' + info + '</div>'
        + '</div>';
      flat.push({ midi: midi, beats: n[1] });
    });
    html += '</div>';
  });
  if (gapCount > 0) {
    html = '<div class="sheet-warn">⚠️ 当前调性有 ' + gapCount + ' 个音超出十孔 C 调音列——切到「12孔半音阶」即可练习</div>' + html;
  }
  sheetEl.innerHTML = html;
  sheetEl._flat = flat;
  practiceTotal = flat.length;
  renderKeySelect();
  updateAudio();
}

function renderKeySelect() {
  var sel = $('keySelect');
  if (!sel) return;
  var opts = currentSong && currentSong.transposeOptions ? currentSong.transposeOptions : null;
  if (!opts || opts.length < 2) { sel.hidden = true; sel.innerHTML = ''; return; }
  sel.hidden = false;
  var html = '<span class="tiny">调性：</span>';
  opts.forEach(function (o) {
    html += '<button class="key-btn' + (o.semis === songKeySemis ? ' active' : '') + '" data-semis="' + o.semis + '">' + o.label + '</button>';
  });
  sel.innerHTML = html;
}

/* 原曲试听播放器 */
var audioLoadedFor = null;
var audioFallbackTried = false;
function updateAudio() {
  var panel = $('songAudio'), player = $('audioPlayer'), meta = $('audioMeta');
  if (!panel) return;
  if (currentSong && currentSong.audio) {
    panel.hidden = false;
    meta.textContent = currentSong.id === 'wozai' ? '（自动检测：F大调 · 速度约70 · 4分09秒）' : '';
    if (audioLoadedFor !== currentSong.id) {
      audioLoadedFor = currentSong.id;
      audioFallbackTried = false;
      player.style.display = '';
      $('audioHint').textContent = '';
      player.src = encodeURI(currentSong.audio);
    }
  } else {
    panel.hidden = true;
    if (player.src) { player.pause(); player.removeAttribute('src'); }
    audioLoadedFor = null;
  }
}

/* 试听（自动演奏） */
function toggleDemo(song, btn) {
  if (btn.classList.contains('stop')) {
    stopDemo();
    return;
  }
  if (currentSong !== song) songKeySemis = 0;
  currentSong = song;
  stopPractice();
  stopDemo();
  renderSheet();
  AudioEngine.stopDemo();
  demoTimeouts = [];
  var chips = sheetEl.querySelectorAll('.chip');
  var flat = sheetEl._flat || [];
  var beatDur = 60 / song.bpm;
  var t = AudioEngine.ctx ? AudioEngine.ctx.currentTime : 0;
  var startT = t + 0.35;
  var tCursor = 0;
  var demoBtns = document.querySelectorAll('.btn-demo');
  Array.prototype.forEach.call(demoBtns, function (b) { b.classList.remove('stop'); b.textContent = '▶ 试听'; });
  btn.classList.add('stop');
  btn.textContent = '⏹ 停止';
  var voices = [];
  for (var i = 0; i < flat.length; i++) {
    (function (idx) {
      var midi = flat[idx].midi;
      var beats = flat[idx].beats;
      var dur = beats * beatDur * 0.92;
      var v = AudioEngine.play(midi, {
        dir: (instrument === 'piano' || !findNote(mode, midi)) ? 'blow' : findNote(mode, midi).dir,
        instrument: instrument,
        startT: startT + tCursor,
        dur: dur,
        velocity: 0.8
      });
      voices.push(v);
      // UI 高亮
      demoTimeouts.push(setTimeout(function () {
        highlightChip(idx);
      }, (tCursor + 0.35) * 1000));
      tCursor += beats * beatDur;
    })(i);
  }
  demoTimeouts.push(setTimeout(function () {
    stopDemo();
  }, (tCursor + 0.8) * 1000));
  AudioEngine.demoVoices = voices;
}

function stopDemo() {
  demoTimeouts.forEach(function (t) { clearTimeout(t); });
  demoTimeouts = [];
  AudioEngine.stopDemo();
  var demoBtns = document.querySelectorAll('.btn-demo');
  Array.prototype.forEach.call(demoBtns, function (b) { b.classList.remove('stop'); b.textContent = '▶ 试听'; });
  clearChipCurrent();
}

function highlightChip(idx) {
  clearChipCurrent();
  var chips = sheetEl.querySelectorAll('.chip');
  if (chips[idx]) {
    chips[idx].classList.add('current');
    chips[idx].scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
}
function clearChipCurrent() {
  var cur = sheetEl.querySelector('.chip.current');
  if (cur) cur.classList.remove('current');
}

/* 跟练 */
function startPractice(song) {
  if (song && currentSong !== song) { currentSong = song; songKeySemis = 0; }
  else if (song) currentSong = song;
  stopDemo();
  renderSheet();
  practicing = true;
  practiceIndex = 0;
  hudEl.hidden = false;
  updateProgress();
  highlightChip(0);
}
function stopPractice() {
  practicing = false;
  hudEl.hidden = true;
  clearChipCurrent();
}
function updateProgress() {
  progressEl.textContent = '第 ' + Math.min(practiceIndex + 1, practiceTotal) + ' / ' + practiceTotal + ' 个音'
    + (practiceIndex >= practiceTotal ? ' · 🎉 完成啦！' : '');
}

function onPracticeNote(midi) {
  if (!practicing || !sheetEl._flat) return;
  var expected = sheetEl._flat[practiceIndex];
  if (!expected) return;
  if (midi === expected.midi) {
    practiceIndex++;
    updateProgress();
    if (practiceIndex < practiceTotal) {
      highlightChip(practiceIndex);
    } else {
      clearChipCurrent();
    }
  } else {
    var chips = sheetEl.querySelectorAll('.chip');
    if (chips[practiceIndex]) {
      chips[practiceIndex].classList.add('miss');
      setTimeout(function () {
        var c2 = sheetEl.querySelectorAll('.chip')[practiceIndex];
        if (c2) c2.classList.remove('miss');
      }, 320);
    }
  }
}

/* ---------- 7. 演奏交互 ---------- */
function ensureAudio() {
  var resumed;
  try { resumed = AudioEngine.unlockFromGesture(); }
  catch (e) { resumed = Promise.reject(e); }
  if (!AudioEngine.ctx) {
    setAudioStatus('此浏览器不支持网页音频，请更新 Safari 或尝试其他浏览器。');
    return false;
  }
  if (AudioEngine.ctx.state !== 'running') {
    audioUnlocking = true;
    setAudioStatus('正在启用声音…如果仍无声，请再点一次琴键并检查手机静音/音量设置。');
    Promise.resolve(resumed).then(function () {
      audioUnlocking = false;
      if (AudioEngine.ctx && AudioEngine.ctx.state === 'running') updateNowPlaying();
      else setAudioStatus('声音未能启用，请再点一次琴键，并检查手机静音/音量设置。');
    }).catch(function () {
      audioUnlocking = false;
      setAudioStatus('声音未能启用，请再点一次琴键，并检查手机静音/音量设置。');
    });
  }
  return true;
}

function setAudioStatus(message) {
  var target = instrument === 'piano' ? pianoNowPlayingEl : nowPlayingEl;
  if (target) target.textContent = message;
}

function startNote(hole, dir, id) {
  if (!ensureAudio()) return;
  var L = getLayout(mode);
  var midi = dir === 'blow' ? L.blow[hole] : L.draw[hole];
  if (AudioEngine.held.size >= 10) {
    var firstKey = AudioEngine.held.keys().next().value;
    var old = AudioEngine.held.get(firstKey);
    if (old) old.release();
    AudioEngine.held.delete(firstKey);
  }
  var voice = AudioEngine.play(midi, { dir: dir, velocity: 0.85 });
  if (!voice) return;
  AudioEngine.held.set(id, { voice: voice, hole: hole, dir: dir, midi: midi });
  applyMods();
  updateHoleUI();
  updateNowPlaying();
  // 跟练按“实际发音”比对：半音阶按住推键时实际音高 +1 半音
  var eff = midi;
  if (mode === 'chromatic' && (spaceDown || bendBtnDown)) eff = midi + 1;
  onPracticeNote(eff);
}

function startNotePiano(midi, id) {
  if (!ensureAudio()) return;
  if (AudioEngine.held.size >= 10) {
    var firstKey = AudioEngine.held.keys().next().value;
    var old = AudioEngine.held.get(firstKey);
    if (old) old.release();
    AudioEngine.held.delete(firstKey);
  }
  var voice = AudioEngine.play(midi, { dir: 'blow', instrument: 'piano', velocity: 0.9 });
  if (!voice) return;
  AudioEngine.held.set(id, { voice: voice, hole: null, dir: null, midi: midi, instrument: 'piano' });
  updatePianoUI();
  updateNowPlaying();
  onPracticeNote(midi);
}

function releaseNote(id) {
  var info = AudioEngine.held.get(id);
  if (!info) return;
  info.voice.release();
  AudioEngine.held.delete(id);
  updateHoleUI();
  updatePianoUI();
  updateNowPlaying();
}
function releasePointerNotes() {
  var ids = [];
  AudioEngine.held.forEach(function (v, id) { if (id.indexOf('ptr:') === 0) ids.push(id); });
  ids.forEach(releaseNote);
}
function releaseAllNotes() {
  AudioEngine.releaseAll();
  updateHoleUI();
  updatePianoUI();
  updateNowPlaying();
}

/* Shift=压音 / 空格=推键（只作用于口琴） */
function applyMods() {
  var modOn = mode === 'diatonic' ? (shiftDown || bendBtnDown) : (spaceDown || bendBtnDown);
  AudioEngine.held.forEach(function (info) {
    if (info.instrument === 'piano') return;
    var ratio = 1;
    if (modOn) {
      if (mode === 'diatonic') {
        var bend = info.dir === 'draw' ? MODES.diatonic.drawBend[info.hole] : MODES.diatonic.blowBend[info.hole];
        ratio = Math.pow(2, -bend / 12);
      } else {
        ratio = Math.pow(2, MODES.chromatic.slideSemis / 12);
      }
    }
    info.voice.glideTo(ratio);
  });
  updateHoleUI();
}

function updateHoleUI() {
  var holes = harpEl ? harpEl.querySelectorAll('.hole') : [];
  for (var h = 0; h < holes.length; h++) {
    var el = document.getElementById('hole' + h);
    if (!el) continue;
    var blowOn = false, drawOn = false;
    AudioEngine.held.forEach(function (info) {
      if (info.hole === h) {
        if (info.dir === 'blow') blowOn = true; else drawOn = true;
      }
    });
    el.classList.toggle('active-blow', blowOn);
    el.classList.toggle('active-draw', drawOn);
  }
}
function updatePianoUI() {
  var els = pianoEl ? pianoEl.querySelectorAll('.pkey') : [];
  Array.prototype.forEach.call(els, function (el) {
    var m = parseInt(el.getAttribute('data-midi'), 10);
    var on = false;
    AudioEngine.held.forEach(function (info) { if (info.midi === m) on = true; });
    el.classList.toggle('active', on);
  });
}
function updateNowPlaying() {
  if (audioUnlocking || (AudioEngine.ctx && AudioEngine.ctx.state !== 'running')) return;
  var parts = [];
  AudioEngine.held.forEach(function (info) {
    var label;
    if (info.instrument === 'piano') {
      label = '<b>' + midiToName(info.midi) + '</b>钢琴';
    } else {
      var dirTxt = info.dir === 'blow' ? '吹' : '吸';
      label = '<b>' + midiToName(info.midi) + '</b>' + dirTxt + '·' + (info.hole + 1) + '孔';
    }
    parts.push(label);
  });
  var html = parts.length ? '正在发声：' + parts.join('，') : (instrument === 'piano' ? '按下键盘开始弹吧～' : '按下键盘开始吹吧～');
  nowPlayingEl.innerHTML = html;
  if (pianoNowPlayingEl) pianoNowPlayingEl.innerHTML = html;
}

/* ---------- 8. 键盘事件 ---------- */
var KEYMAP = {};
for (var i = 0; i < 10; i++) {
  KEYMAP['Key' + BLOW_KEYS[i]] = { hole: i, dir: 'blow' };
  KEYMAP['Key' + DRAW_KEYS[i]] = { hole: i, dir: 'draw' };
  KEYMAP['Digit' + ((i + 1) % 10)] = { hole: i, dir: 'blow' };
}
KEYMAP['Semicolon'] = { hole: 9, dir: 'draw' };

function onKeyDown(e) {
  var active = document.activeElement;
  if (active && (active.isContentEditable || /^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(active.tagName))) return;
  if (e.code === 'Space') { e.preventDefault(); }
  if (instrument === 'piano') {
    if (e.repeat) return;
    var m = PIANO_BY_CODE[e.code];
    if (m != null) {
      ensureAudio();
      e.preventDefault();
      startNotePiano(m, 'key:' + e.code);
    }
    return;
  }
  if (e.repeat) {
    if (e.code === 'ShiftLeft' || e.code === 'ShiftRight') { shiftDown = true; applyMods(); }
    if (e.code === 'Space') { spaceDown = true; applyMods(); }
    return;
  }
  var k = KEYMAP[e.code];
  if (k) {
    ensureAudio();
    e.preventDefault();
    startNote(k.hole, k.dir, 'key:' + e.code);
    return;
  }
  if (e.code === 'ShiftLeft' || e.code === 'ShiftRight') { shiftDown = true; applyMods(); }
  else if (e.code === 'Space') { spaceDown = true; applyMods(); }
}
function onKeyUp(e) {
  if (instrument === 'piano') {
    if (PIANO_BY_CODE[e.code] != null) {
      releaseNote('key:' + e.code);
    }
    return;
  }
  var k = KEYMAP[e.code];
  if (k) {
    releaseNote('key:' + e.code);
    return;
  }
  if (e.code === 'ShiftLeft' || e.code === 'ShiftRight') { shiftDown = false; applyMods(); }
  else if (e.code === 'Space') { spaceDown = false; applyMods(); }
}

/* ---------- 9. 启动 / 导出 ---------- */
if (typeof document !== 'undefined') {
  initUI();
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    noteToMidi: noteToMidi, midiToName: midiToName, midiToJianpu: midiToJianpu,
    MODES: MODES, SONGS: SONGS, findNote: findNote, findNoteChromatic: findNoteChromatic,
    keyLabel: keyLabel, BLOW_KEYS: BLOW_KEYS, DRAW_KEYS: DRAW_KEYS,
    PIANO_KEYS: PIANO_KEYS, PIANO_BY_CODE: PIANO_BY_CODE, pianoKeyFor: pianoKeyFor
  };
}
})();
