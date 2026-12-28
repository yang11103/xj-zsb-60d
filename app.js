/* ==========================================================================
   专升本 60 天轻冲刺 · 双页极简复习应用 (app.js)
   仅 2 个界面：「学习」（彩色重点微课 + 当日15题）｜「复习」（预估300分 + 星图方格阵 + 错题本）
   规则：3级熟练度 -> 自动归档「已会」｜每组15题智能穿插新题/错题/巩固｜选项随机打乱+变式防背字母
   同步：GitHub 私有 Gist 独立文件 (xj-zsb-60d-sync.json) 按时间戳合并，不干扰旧版网站
   ========================================================================== */

const STORAGE_KEY = 'xj_zsb_60d_state_v1';
const GIST_FILENAME = 'xj-zsb-60d-sync.json';
const MASTER_STREAK = 3;
const ROUND_SIZE = 15;
const SUMMARY_ROUND_SIZE = 50;
const CONS_L1_COOLDOWN_MS = 10 * 60 * 1000;      // 跨课自动回炉建议间隔至少 10 分钟

const App = {
  banks: {
    politics: null,
    chinese: null
  },
  qIndex: {}, // qid -> { ...q, subject, lessonTitle, module }

  state: {
    settings: {
      startDate: '2026-12-25',
      examDate: '2027-02-22',
      targetScore: 240,
      theme: 'light',
      updatedAt: 0
    },
    // qid -> { streak: 0..3, mastered: bool, wrongCount: int, attempts: int, correct: int, lastVariantIdx: int, lastSeenAt: ms, updatedAt: ms }
    progress: {},
    // "YYYY-MM-DD" -> { count: int, updatedAt: ms }
    dailyLogs: {},
    // Local only (never pushed to Gist)
    syncConfig: {
      token: '',
      gistId: '',
      lastSyncAt: 0,
      pendingPush: false
    }
  },

  ui: {
    tab: 'learn',         // 'learn' | 'review'
    subject: 'politics',  // 'politics' | 'chinese'
    activeLessonId: { politics: null, chinese: null },
    lessonCollapsed: false,
    onlyHighlights: false,
    mixReviewed: true,
    showFramework: false,
    // Current inline round per subject (or wrong-book round)
    rounds: {
      politics: null,
      chinese: null,
      wrong: null,
      summary: null
    },
    wrongModeActive: false,
    summaryModeActive: false,
    showArchived: false,
    wrongFilterSubj: 'all', // 'all' | 'politics' | 'chinese'
    matrixOpen: false,
    matrixFilter: 'all',    // 'all' | 'mastered' | 'learning' | 'wrong' | 'unseen'
    matrixSubj: 'all'       // 'all' | 'politics' | 'chinese'
  },

  syncTimer: null,
  toastTimer: null,

  async init() {
    this.loadLocal();
    this.applyTheme();
    await this.loadBanks();
    this.indexAllQuestions();
    this.ensureActiveLessons();
    this.ensureRound(this.ui.subject);
    this.updateHeader();
    this.render();
    this.registerSW();
    this.setupSyncListeners();
    if (this.state.syncConfig.token && navigator.onLine) {
      this.syncGist(false);
    }
  },

  /* ---------------- Persistence & Timestamp Merge ---------------- */
  loadLocal() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        this.state = this.mergeState(this.state, parsed);
        if (parsed.syncConfig) {
          this.state.syncConfig = { ...this.state.syncConfig, ...parsed.syncConfig };
        }
      }
    } catch (e) {
      console.warn('loadLocal failed:', e);
    }
  },

  saveLocal(push = true) {
    try {
      if (push && this.state.syncConfig.token) {
        this.state.syncConfig.pendingPush = true;
      }
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.state));
      this.updateHeader();
      if (push && this.state.syncConfig.token) {
        this.scheduleSync();
      }
    } catch (e) {
      console.warn('saveLocal failed:', e);
    }
  },

  mergeState(base, inc) {
    if (!inc) return base;
    const out = JSON.parse(JSON.stringify(base));
    if (inc.settings && (inc.settings.updatedAt || 0) >= (out.settings.updatedAt || 0)) {
      out.settings = { ...out.settings, ...inc.settings };
    }
    for (const k of ['progress', 'dailyLogs']) {
      const sm = inc[k] || {};
      const dm = out[k] || {};
      for (const [id, rec] of Object.entries(sm)) {
        if (!dm[id] || (rec.updatedAt || 0) > (dm[id].updatedAt || 0)) {
          dm[id] = rec;
        }
      }
      out[k] = dm;
    }
    return out;
  },

  /* ---------------- Bank Loading ---------------- */
  async loadBanks() {
    if (location.protocol === 'http:' || location.protocol === 'https:') {
      try {
        const [pRes, cRes] = await Promise.all([
          fetch('./data/politics-bank.json'),
          fetch('./data/chinese-bank.json')
        ]);
        if (pRes.ok && cRes.ok) {
          this.banks.politics = await pRes.json();
          this.banks.chinese = await cRes.json();
          return;
        }
      } catch (_) {}
    }
    if (window.__BANK_BUNDLE__) {
      this.banks.politics = window.__BANK_BUNDLE__.politics;
      this.banks.chinese = window.__BANK_BUNDLE__.chinese;
      return;
    }
    throw new Error('题库加载失败');
  },

  indexAllQuestions() {
    this.qIndex = {};
    for (const subj of ['politics', 'chinese']) {
      const bank = this.banks[subj];
      if (!bank) continue;
      const lMap = {};
      bank.lessons.forEach((l) => (lMap[l.id] = l));
      bank.questions.forEach((q) => {
        const l = lMap[q.lessonId];
        this.qIndex[q.id] = {
          ...q,
          subject: subj,
          lessonTitle: l ? l.title : '',
          module: l ? l.module : ''
        };
      });
    }
  },

  getProg(qid) {
    return this.state.progress[qid] || {
      streak: 0,
      mastered: false,
      wrongCount: 0,
      attempts: 0,
      correct: 0,
      lastVariantIdx: -1,
      lastSeenAt: 0,
      streak2At: 0,
      updatedAt: 0
    };
  },

  /* ---------------- Day & Score Calculation ---------------- */
  todayKey() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  },

  getPlanDay() {
    const start = new Date((this.state.settings.startDate || '2026-12-25') + 'T00:00:00');
    const now = new Date();
    const diff = Math.floor((now - start) / 86400000) + 1;
    if (diff < 1) return { day: 1, preStart: true, daysLeft: Math.max(1, Math.ceil((start - now) / 86400000)) };
    return { day: Math.min(60, diff), preStart: false, daysLeft: 0 };
  },

  calcSubjectScore(subj) {
    const bank = this.banks[subj];
    if (!bank || !bank.questions.length) {
      return { score: 0, mastered: 0, learning: 0, wrong: 0, unseen: 0, total: 0 };
    }
    let weight = 0, mastered = 0, learning = 0, wrong = 0, unseen = 0;
    for (const q of bank.questions) {
      const p = this.state.progress[q.id];
      if (!p || p.attempts === 0) {
        unseen++;
        continue;
      }
      if (p.mastered || p.streak >= MASTER_STREAK) {
        mastered++;
        weight += 1;
      } else if (p.streak === 2) {
        learning++;
        weight += 0.68;
      } else if (p.streak === 1) {
        learning++;
        weight += 0.36;
      } else {
        wrong++;
        weight += 0.05;
      }
    }
    const score = Math.min(150, Math.round((weight / bank.questions.length) * 150));
    return { score, mastered, learning, wrong, unseen, total: bank.questions.length };
  },

  calcOverall() {
    const pol = this.calcSubjectScore('politics');
    const chi = this.calcSubjectScore('chinese');
    const totalScore = pol.score + chi.score;
    const totalMastered = pol.mastered + chi.mastered;
    const totalQs = pol.total + chi.total;
    const totalActiveWrong = Object.entries(this.state.progress)
      .filter(([qid, p]) => this.qIndex[qid] && p.wrongCount > 0 && !p.mastered && p.streak < MASTER_STREAK).length;
    const totalArchived = Object.entries(this.state.progress)
      .filter(([qid, p]) => this.qIndex[qid] && (p.mastered || p.streak >= MASTER_STREAK)).length;
    const todayCount = this.state.dailyLogs[this.todayKey()]?.count || 0;

    let rank = '🌱 备考萌新', msg = '上班抽空刷 15 题，分数就会稳稳往上跳！';
    if (totalScore >= 270) { rank = '👑 考场王者'; msg = '太强了！已稳超目标 240+，考前保持手感即可！'; }
    else if (totalScore >= 240) { rank = '🎯 已达标 240+'; msg = '恭喜达标！继续巩固错题，稳稳拿下心仪本科！'; }
    else if (totalScore >= 180) { rank = '🔥 稳步逼近'; msg = '已经甩开大部分人了，再点亮几组核心考点就能破 240！'; }
    else if (totalScore >= 120) { rank = '⚡ 蓄力进阶'; msg = '节奏很赞！每天 15 分钟碎片刷题，复利效应很快显现。'; }
    else if (totalScore >= 60) { rank = '🚀 起步加速'; msg = '开局漂亮！做过的题都会反复变式考你，越刷越顺。'; }

    return { pol, chi, totalScore, totalMastered, totalQs, totalActiveWrong, totalArchived, todayCount, rank, msg };
  },

  /* ---------------- Theme & Header ---------------- */
  applyTheme() {
    const t = this.state.settings.theme || 'light';
    document.documentElement.setAttribute('data-theme', t);
    const btn = document.getElementById('theme-toggle');
    if (btn) btn.textContent = t === 'dark' ? '☀️' : '🌙';
  },

  toggleTheme() {
    this.state.settings.theme = this.state.settings.theme === 'dark' ? 'light' : 'dark';
    this.state.settings.updatedAt = Date.now();
    this.applyTheme();
    this.saveLocal();
  },

  updateHeader() {
    const plan = this.getPlanDay();
    const ov = this.calcOverall();
    const meta = document.getElementById('hdr-meta');
    if (meta) {
      meta.textContent = plan.preStart
        ? `明日开启 Day 1 · 预估 ${ov.totalScore}/300`
        : `Day ${plan.day} / 60 · 预估 ${ov.totalScore}/300`;
    }
    const wb = document.getElementById('wrong-badge');
    if (wb) {
      if (ov.totalActiveWrong > 0) {
        wb.style.display = 'inline-flex';
        wb.textContent = ov.totalActiveWrong > 99 ? '99+' : String(ov.totalActiveWrong);
      } else {
        wb.style.display = 'none';
      }
    }
    const chip = document.getElementById('sync-chip');
    const txt = document.getElementById('sync-text');
    if (chip && txt) {
      chip.classList.remove('synced', 'pending');
      if (!this.state.syncConfig.token) {
        txt.textContent = '本地';
      } else if (this.state.syncConfig.pendingPush || !navigator.onLine) {
        chip.classList.add('pending');
        txt.textContent = navigator.onLine ? '待同步' : '离线';
      } else {
        chip.classList.add('synced');
        txt.textContent = '已同步';
      }
    }
  },

  showToast(msg) {
    const root = document.getElementById('toast-root');
    if (!root) return;
    root.innerHTML = `<div class="toast">${this.esc(msg)}</div>`;
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => { root.innerHTML = ''; }, 2000);
  },

  switchTab(tab) {
    this.ui.tab = tab;
    if (tab === 'learn') {
      this.ui.wrongModeActive = false;
      this.ui.summaryModeActive = false;
    }
    document.querySelectorAll('.tab-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === tab);
    });
    window.scrollTo({ top: 0, behavior: 'smooth' });
    this.render();
  },

  /* ---------------- Active Lesson Auto-Rotation ---------------- */
  ensureActiveLessons() {
    for (const subj of ['politics', 'chinese']) {
      const bank = this.banks[subj];
      if (!bank || !bank.lessons.length) continue;
      const curId = this.ui.activeLessonId[subj];
      const curOk = curId && bank.lessons.some((l) => l.id === curId);
      if (!curOk) {
        this.ui.activeLessonId[subj] = this.pickNextLessonId(subj, null);
      }
    }
  },

  getLessonStats(subj, lid) {
    const qs = this.banks[subj].questions.filter((q) => q.lessonId === lid);
    let seen = 0, passed = 0, mastered = 0, readyCount = 0, wrong = 0;
    for (const q of qs) {
      const p = this.getProg(q.id);
      if (p.attempts > 0) seen++;
      if (p.mastered || p.streak >= MASTER_STREAK) {
        mastered++;
        readyCount++;
        passed++;
      } else if (p.streak >= 2) {
        readyCount++;
        passed++;
      } else if (p.streak >= 1) {
        passed++;
      } else if (p.wrongCount > 0 && p.streak === 0) {
        wrong++;
      }
    }
    const total = qs.length;
    const unpassed = total - passed;
    const allDone = total > 0 && mastered === total;
    const allReady = total > 0 && readyCount === total;
    const allCleared = total > 0 && passed === total;
    const status = allDone ? 'mastered' : (allCleared ? 'cleared' : (seen > 0 ? 'in_progress' : 'unstarted'));
    return {
      total,
      seen,
      passed,
      unpassed,
      mastered,
      readyCount,
      wrong,
      allDone,
      allReady,
      allCleared,
      status
    };
  },

  pickNextLessonId(subj, afterLessonId) {
    const lessons = this.banks[subj].lessons;
    let startIdx = 0;
    if (afterLessonId) {
      const idx = lessons.findIndex((l) => l.id === afterLessonId);
      if (idx !== -1) startIdx = (idx + 1) % lessons.length;
    }
    // Priority 1: first lesson not yet cleared (still has unseen or active-wrong questions)
    for (let i = 0; i < lessons.length; i++) {
      const l = lessons[(startIdx + i) % lessons.length];
      if (!this.getLessonStats(subj, l.id).allCleared) return l.id;
    }
    // Priority 2: first lesson not all ready (>= 2/3)
    for (let i = 0; i < lessons.length; i++) {
      const l = lessons[(startIdx + i) % lessons.length];
      if (!this.getLessonStats(subj, l.id).allReady) return l.id;
    }
    // Priority 3: first unmastered lesson
    for (let i = 0; i < lessons.length; i++) {
      const l = lessons[(startIdx + i) % lessons.length];
      if (!this.getLessonStats(subj, l.id).allDone) return l.id;
    }
    return lessons[startIdx].id;
  },

  goToNextLesson() {
    const subj = this.ui.subject;
    const nextId = this.pickNextLessonId(subj, this.ui.activeLessonId[subj]);
    const nextLesson = this.banks[subj].lessons.find((l) => l.id === nextId);
    this.ui.activeLessonId[subj] = nextId;
    this.ui.lessonCollapsed = false;
    this.ui.showFramework = false;
    this.ui.wrongModeActive = false;
    this.ui.summaryModeActive = false;
    this.buildRound(subj);
    window.scrollTo({ top: 0, behavior: 'smooth' });
    this.render();
    if (nextLesson) {
      this.showToast(`已进入下一章：${nextLesson.module} · ${nextLesson.title}`);
    }
  },

  redrillCurrentLesson() {
    const subj = this.ui.subject;
    this.ui.lessonCollapsed = false;
    this.ui.showFramework = false;
    this.ui.wrongModeActive = false;
    this.ui.summaryModeActive = false;
    this.buildRound(subj, { forceReview: true });
    window.scrollTo({ top: 0, behavior: 'smooth' });
    this.render();
    this.showToast('开始重刷本章，变式巩固冲满星！');
  },

  rotateLesson() {
    this.goToNextLesson();
  },

  selectLesson(lid) {
    const subj = this.ui.subject;
    this.ui.activeLessonId[subj] = lid;
    this.ui.lessonCollapsed = false;
    this.ui.showFramework = false;
    this.ui.wrongModeActive = false;
    this.ui.summaryModeActive = false;
    this.buildRound(subj);
    this.closeModal();
    window.scrollTo({ top: 0, behavior: 'smooth' });
    this.render();
  },

  startQuizStage() {
    const round = this.getActiveRound();
    if (!round) return;
    round.stage = 'quiz';
    this.ui.lessonCollapsed = true;
    window.scrollTo({ top: 0, behavior: 'smooth' });
    this.render();
  },

  toggleMixReviewed() {
    this.ui.mixReviewed = !this.ui.mixReviewed;
    this.buildRound(this.ui.subject);
    this.render();
    this.showToast(this.ui.mixReviewed ? '已开启：末尾穿插已学错题/巩固' : '已切换为：仅刷本课（不穿插旧题）');
  },

  toggleFramework() {
    this.ui.showFramework = !this.ui.showFramework;
    this.render();
  },

  switchSubject(subj) {
    this.ui.subject = subj;
    this.ui.wrongModeActive = false;
    this.ui.summaryModeActive = false;
    this.ensureRound(subj);
    this.render();
  },

  /* ---------------- Smart 15-Question Round Builder (New + Wrong + Consolidation + Variant + Shuffle) ---------------- */
  ensureRound(subj) {
    if (!this.ui.rounds[subj]) {
      this.buildRound(subj);
    }
  },

  makeDisplayItem(baseQ, forceVariant = false) {
    const prog = this.getProg(baseQ.id);
    const variants = baseQ.variants || [];
    let chosen = {
      stem: baseQ.stem,
      options: baseQ.options,
      answerIndex: baseQ.answerIndex,
      tip: baseQ.tip,
      tag: baseQ.tag || '原题',
      isVariant: false,
      variantIdx: -1
    };

    // Use variant on repeat (when seen before or wrong before or forced) if available
    const shouldTryVariant = variants.length > 0 && (forceVariant || prog.attempts > 0 || prog.wrongCount > 0);
    if (shouldTryVariant) {
      // Alternate between original and variants so it's never identical twice in a row
      const nextIdx = (prog.lastVariantIdx + 1) % (variants.length + 1);
      if (nextIdx < variants.length) {
        const v = variants[nextIdx];
        chosen = {
          stem: v.stem,
          options: v.options,
          answerIndex: v.answerIndex,
          tip: v.tip || baseQ.tip,
          tag: v.tag || '变式',
          isVariant: true,
          variantIdx: nextIdx
        };
      }
    }

    // Shuffle options unless it's a 2-option true/false fixed pair
    const order = chosen.options.map((_, i) => i);
    if (chosen.options.length > 2) {
      for (let i = order.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [order[i], order[j]] = [order[j], order[i]];
      }
    }
    const shuffledOptions = order.map((idx) => chosen.options[idx]);
    const newAnsIdx = order.indexOf(chosen.answerIndex);

    return {
      qid: baseQ.id,
      subject: this.qIndex[baseQ.id]?.subject || this.ui.subject,
      lessonId: baseQ.lessonId,
      module: this.qIndex[baseQ.id]?.module || '',
      source: baseQ.source || '',
      aiGenerated: !!baseQ.aiGenerated,
      stem: chosen.stem,
      options: shuffledOptions,
      answerIndex: newAnsIdx,
      tip: chosen.tip,
      tag: chosen.tag,
      isVariant: chosen.isVariant,
      variantIdx: chosen.variantIdx,
      studyPoint: baseQ.studyPoint || null
    };
  },

  makeDisplayItemWithForm(baseQ, formIdx = -1) {
    const variants = baseQ.variants || [];
    let chosen = {
      stem: baseQ.stem,
      options: baseQ.options,
      answerIndex: baseQ.answerIndex,
      tip: baseQ.tip,
      tag: baseQ.tag || '原题',
      isVariant: false,
      variantIdx: -1
    };
    if (formIdx >= 0 && formIdx < variants.length) {
      const v = variants[formIdx];
      chosen = {
        stem: v.stem,
        options: v.options,
        answerIndex: v.answerIndex,
        tip: v.tip || baseQ.tip,
        tag: v.tag || '变式',
        isVariant: true,
        variantIdx: formIdx
      };
    }
    const order = chosen.options.map((_, i) => i);
    if (chosen.options.length > 2) {
      for (let i = order.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [order[i], order[j]] = [order[j], order[i]];
      }
    }
    const shuffledOptions = order.map((idx) => chosen.options[idx]);
    const newAnsIdx = order.indexOf(chosen.answerIndex);
    return {
      qid: baseQ.id,
      subject: this.qIndex[baseQ.id]?.subject || this.ui.subject,
      lessonId: baseQ.lessonId,
      module: this.qIndex[baseQ.id]?.module || '',
      source: baseQ.source || '',
      aiGenerated: !!baseQ.aiGenerated,
      stem: chosen.stem,
      options: shuffledOptions,
      answerIndex: newAnsIdx,
      tip: chosen.tip,
      tag: chosen.tag,
      isVariant: chosen.isVariant,
      variantIdx: chosen.variantIdx,
      studyPoint: baseQ.studyPoint || null,
      kind: 'summary'
    };
  },

  getMasteredPool(subj) {
    const bank = this.banks[subj];
    if (!bank || !bank.questions) return [];
    return bank.questions.filter((q) => {
      const p = this.state.progress[q.id];
      return !!(p && (p.mastered || p.streak >= MASTER_STREAK));
    });
  },

  startSummaryRound(subj) {
    const bank = this.banks[subj];
    if (!bank) return;
    const pool = this.getMasteredPool(subj);
    if (!pool.length) {
      this.showToast(`「${bank.title}」还没有已会题目，连对 3 次自动解锁！`);
      return;
    }
    const shuffleCopy = (arr) => {
      const out = [...arr];
      for (let i = out.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [out[i], out[j]] = [out[j], out[i]];
      }
      return out;
    };

    const items = [];
    if (pool.length >= SUMMARY_ROUND_SIZE) {
      const picked = shuffleCopy(pool).slice(0, SUMMARY_ROUND_SIZE);
      for (const q of picked) {
        items.push({ ...this.makeDisplayItem(q, true), kind: 'summary' });
      }
    } else {
      let waveIdx = 0;
      while (items.length < SUMMARY_ROUND_SIZE) {
        const wave = shuffleCopy(pool);
        if (wave.length >= 2 && items.length > 0 && wave[0].id === items[items.length - 1].qid) {
          [wave[0], wave[1]] = [wave[1], wave[0]];
        }
        for (const q of wave) {
          if (items.length >= SUMMARY_ROUND_SIZE) break;
          const vLen = (q.variants || []).length;
          const slot = (waveIdx + (vLen > 0 ? 1 : 0)) % (vLen + 1);
          const formIdx = slot === 0 ? -1 : (slot - 1);
          items.push(this.makeDisplayItemWithForm(q, formIdx));
        }
        waveIdx++;
      }
    }

    this.ui.rounds.summary = {
      title: `${bank.title}已会小结（${SUMMARY_ROUND_SIZE}题）`,
      subject: subj,
      subjectTitle: bank.title,
      poolSize: pool.length,
      isWrongRound: false,
      isSummaryRound: true,
      stage: 'quiz',
      studyItems: [],
      items,
      index: 0,
      chosenIdx: null,
      answered: false,
      justMasteredItem: false,
      correctCount: 0,
      forgotCount: 0,
      newlyMastered: 0,
      startScore: this.calcOverall().totalScore,
      comp: { cLesson: 0, cMix: 0, cNew: 0, cWrong: 0, cCons: items.length }
    };
    this.ui.summaryModeActive = true;
    this.ui.wrongModeActive = false;
    this.ui.tab = 'learn';
    document.querySelectorAll('.tab-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === 'learn');
    });
    window.scrollTo({ top: 0, behavior: 'smooth' });
    this.render();
  },

  resumeSummaryRound() {
    const r = this.ui.rounds.summary;
    if (!r || r.index >= r.items.length) return;
    this.ui.summaryModeActive = true;
    this.ui.wrongModeActive = false;
    this.ui.tab = 'learn';
    document.querySelectorAll('.tab-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === 'learn');
    });
    window.scrollTo({ top: 0, behavior: 'smooth' });
    this.render();
  },

  exitSpecialRoundToReview() {
    this.ui.wrongModeActive = false;
    this.ui.summaryModeActive = false;
    this.switchTab('review');
  },

  buildRound(subj, opts = {}) {
    const forceReview = !!opts.forceReview;
    const bank = this.banks[subj];
    if (!bank) return;
    const allQs = bank.questions;
    const activeLid = this.ui.activeLessonId[subj];
    const lessonObj = bank.lessons.find((l) => l.id === activeLid);
    const lessonTitle = lessonObj ? lessonObj.title : bank.title;
    const now = Date.now();
    const pickedIds = new Set();
    const frontLessonItems = [];
    const tailMixItems = [];
    let isLessonReview = false;
    let cNew = 0, cWrong = 0, cCons = 0;

    const addTo = (bucket, q, kind, forceVariant = false) => {
      if (!q || pickedIds.has(q.id)) return false;
      pickedIds.add(q.id);
      bucket.push({ ...this.makeDisplayItem(q, forceVariant), kind });
      if (kind === 'new') cNew++;
      else if (kind === 'wrong') cWrong++;
      else cCons++;
      return true;
    };

    // 1. Current lesson unpassed pool in NATURAL lesson order (active-wrong -> unseen)
    const lessonAll = allQs.filter((q) => q.lessonId === activeLid);
    const unpassedWrong = lessonAll.filter((q) => {
      const p = this.getProg(q.id);
      return !p.mastered && p.wrongCount > 0 && p.streak === 0;
    });
    const unpassedUnseen = lessonAll.filter((q) => this.getProg(q.id).attempts === 0);
    const unpassedPool = [...unpassedWrong, ...unpassedUnseen];

    if (forceReview || unpassedPool.length === 0) {
      // Explicit redrill or already-cleared chapter: review ONLY this lesson's own questions
      isLessonReview = true;
      const reviewPool = [...lessonAll].sort((a, b) => {
        const pa = this.getProg(a.id), pb = this.getProg(b.id);
        const ma = pa.mastered ? 1 : 0, mb = pb.mastered ? 1 : 0;
        if (ma !== mb) return ma - mb;
        if (pa.streak !== pb.streak) return pa.streak - pb.streak;
        return (pa.lastSeenAt || 0) - (pb.lastSeenAt || 0);
      });
      for (const q of reviewPool.slice(0, ROUND_SIZE)) {
        addTo(frontLessonItems, q, 'cons', true);
      }
    } else {
      // 2. Tail throwbacks: STRICTLY already-studied (attempts > 0) items from OTHER lessons (never unseen!)
      if (this.ui.mixReviewed) {
        const wrongOther = allQs
          .filter((q) => {
            if (q.lessonId === activeLid) return false;
            const p = this.getProg(q.id);
            return p.attempts > 0 && p.wrongCount > 0 && !p.mastered && p.streak < MASTER_STREAK;
          })
          .sort((a, b) => this.getProg(b.id).wrongCount - this.getProg(a.id).wrongCount);
        for (const q of wrongOther.slice(0, 4).sort(() => Math.random() - 0.5)) {
          if (tailMixItems.length >= 2) break;
          addTo(tailMixItems, q, 'wrong', true);
        }

        const consOther = allQs
          .filter((q) => {
            if (q.lessonId === activeLid || pickedIds.has(q.id)) return false;
            const p = this.getProg(q.id);
            if (p.attempts <= 0 || p.mastered) return false;
            if (p.streak === 1 || p.streak === 2) {
              return (now - (p.lastSeenAt || 0)) >= CONS_L1_COOLDOWN_MS;
            }
            return false;
          })
          .sort((a, b) => this.getProg(a.id).lastSeenAt - this.getProg(b.id).lastSeenAt);
        for (const q of consOther) {
          if (tailMixItems.length >= 3) break;
          addTo(tailMixItems, q, 'cons', true);
        }
      }

      // 3. Fill front strictly from ACTIVE lesson unpassed pool (zero cross-lesson unseen leakage!)
      const lessonCap = Math.max(0, ROUND_SIZE - tailMixItems.length);
      for (const q of unpassedPool) {
        if (frontLessonItems.length >= lessonCap) break;
        const p = this.getProg(q.id);
        const kind = p.attempts === 0 ? 'new' : 'wrong';
        addTo(frontLessonItems, q, kind, kind !== 'new');
      }
    }

    // Keep natural order for Step 1 study notes, shuffle quiz order within current lesson
    const studyItems = [...frontLessonItems];
    const shuffledFront = [...frontLessonItems].sort(() => Math.random() - 0.5);
    tailMixItems.sort(() => Math.random() - 0.5);
    const pickedItems = [...shuffledFront, ...tailMixItems];

    this.ui.rounds[subj] = {
      title: `${lessonTitle} · 本组 ${pickedItems.length} 题`,
      lessonId: activeLid,
      isWrongRound: false,
      isLessonReview,
      stage: 'study', // 'study' (先背本组考点) -> 'quiz' (开始刷这组题)
      studyItems,
      items: pickedItems,
      index: 0,
      chosenIdx: null,
      answered: false,
      justMasteredItem: false,
      correctCount: 0,
      newlyMastered: 0,
      startScore: this.calcOverall().totalScore,
      comp: { cLesson: frontLessonItems.length, cMix: tailMixItems.length, cNew, cWrong, cCons }
    };
  },

  startWrongRound(singleQid = null) {
    let qs = [];
    if (singleQid && this.qIndex[singleQid]) {
      qs = [this.qIndex[singleQid]];
    } else {
      qs = this.getWrongList().slice(0, ROUND_SIZE).map((x) => x.q);
    }
    if (!qs.length) return this.showToast('当前没有待消灭的错题 🎉');

    this.ui.rounds.wrong = {
      title: singleQid ? '单题变式重练' : `错题专项回炉（${qs.length}题）`,
      isWrongRound: true,
      stage: 'quiz',
      studyItems: [],
      items: qs.map((q) => ({ ...this.makeDisplayItem(q, true), kind: 'wrong' })),
      index: 0,
      chosenIdx: null,
      answered: false,
      correctCount: 0,
      newlyMastered: 0,
      startScore: this.calcOverall().totalScore,
      comp: { cNew: 0, cWrong: qs.length, cCons: 0 }
    };
    this.ui.tab = 'learn';
    this.ui.wrongModeActive = true;
    this.ui.summaryModeActive = false;
    document.querySelectorAll('.tab-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === 'learn');
    });
    window.scrollTo({ top: 0, behavior: 'smooth' });
    this.render();
  },

  getWrongList() {
    const arr = [];
    for (const [qid, p] of Object.entries(this.state.progress)) {
      const q = this.qIndex[qid];
      if (!q) continue;
      if (p.wrongCount > 0 && !p.mastered && p.streak < MASTER_STREAK) {
        if (this.ui.wrongFilterSubj === 'all' || q.subject === this.ui.wrongFilterSubj) {
          arr.push({ q, p });
        }
      }
    }
    // Sort: wrongCount DESC, then streak ASC (错得越多排越前!)
    arr.sort((a, b) => (b.p.wrongCount - a.p.wrongCount) || (a.p.streak - b.p.streak));
    return arr;
  },

  getArchivedList() {
    const arr = [];
    for (const [qid, p] of Object.entries(this.state.progress)) {
      const q = this.qIndex[qid];
      if (q && (p.mastered || p.streak >= MASTER_STREAK)) {
        arr.push({ q, p });
      }
    }
    arr.sort((a, b) => (b.p.updatedAt || 0) - (a.p.updatedAt || 0));
    return arr;
  },

  /* ---------------- Answering & 3-Level Mastery Update ---------------- */
  getActiveRound() {
    if (this.ui.summaryModeActive && this.ui.rounds.summary) return this.ui.rounds.summary;
    if (this.ui.wrongModeActive && this.ui.rounds.wrong) return this.ui.rounds.wrong;
    return this.ui.rounds[this.ui.subject];
  },

  answerOption(idx) {
    const round = this.getActiveRound();
    if (!round || round.answered) return;
    const item = round.items[round.index];
    const ok = idx === item.answerIndex;
    round.answered = true;
    round.chosenIdx = idx;
    round.justMasteredItem = false;

    const now = Date.now();
    const prev = this.getProg(item.qid);
    const prevStreak = Number(prev.streak) || 0;
    let nextStreak = 0;
    let mastered = false;
    let justMastered = false;

    if (ok) {
      if (prev.mastered || prevStreak >= MASTER_STREAK) {
        nextStreak = MASTER_STREAK;
        mastered = true;
      } else {
        nextStreak = prevStreak + 1;
        mastered = nextStreak >= MASTER_STREAK;
        justMastered = mastered;
      }
    }

    round.justMasteredItem = justMastered;
    this.state.progress[item.qid] = {
      streak: nextStreak,
      mastered,
      wrongCount: ok ? (prev.wrongCount || 0) : ((prev.wrongCount || 0) + 1),
      attempts: (prev.attempts || 0) + 1,
      correct: (prev.correct || 0) + (ok ? 1 : 0),
      lastVariantIdx: item.variantIdx,
      lastSeenAt: now,
      updatedAt: now
    };

    const tk = this.todayKey();
    const curLog = this.state.dailyLogs[tk] || { count: 0, updatedAt: 0 };
    this.state.dailyLogs[tk] = { count: curLog.count + 1, updatedAt: now };

    if (ok) round.correctCount++;
    else if (round.isSummaryRound) round.forgotCount = (round.forgotCount || 0) + 1;
    if (justMastered) {
      round.newlyMastered++;
      this.showToast('🎉 已点亮归档进「已会」星图！');
    }

    this.saveLocal();
    this.render();
  },

  nextQuestion() {
    const round = this.getActiveRound();
    if (!round) return;
    round.index++;
    round.answered = false;
    round.chosenIdx = null;
    round.justMasteredItem = false;
    this.render();
  },

  startAnotherRound() {
    if (this.ui.wrongModeActive) {
      this.ui.wrongModeActive = false;
    }
    const st = this.getLessonStats(this.ui.subject, this.ui.activeLessonId[this.ui.subject]);
    if (st.allDone || st.allCleared) {
      this.goToNextLesson();
      return;
    }
    this.ui.lessonCollapsed = false;
    this.ui.showFramework = false;
    this.buildRound(this.ui.subject);
    window.scrollTo({ top: 0, behavior: 'smooth' });
    this.render();
  },

  /* ---------------- Rendering ---------------- */
  render() {
    const root = document.getElementById('main-view');
    if (!root) return;
    if (this.ui.tab === 'learn') {
      root.innerHTML = this.renderLearnTab();
    } else {
      root.innerHTML = this.ui.matrixOpen ? this.renderMatrixView() : this.renderReviewTab();
    }
  },

  renderSemanticText(point) {
    // Replace keywords with 4-color highlight spans without double-replacing inside tags
    const text = point.text || '';
    const h = point.h || {};
    const pairs = [];
    for (const c of ['r', 'y', 'b', 'g']) {
      for (const kw of (h[c] || [])) {
        if (kw) pairs.push({ kw, c });
      }
    }
    if (!pairs.length) return this.esc(text);
    // Longer keywords first to avoid partial overlap
    pairs.sort((a, b) => b.kw.length - a.kw.length);
    let result = this.esc(text);
    const placeholders = [];
    for (const { kw, c } of pairs) {
      const ekw = this.esc(kw);
      if (result.includes(ekw)) {
        const token = `\x00HL${placeholders.length}\x00`;
        placeholders.push(`<span class="hl-${c}">${ekw}</span>`);
        result = result.split(ekw).join(token);
      }
    }
    for (let i = 0; i < placeholders.length; i++) {
      result = result.split(`\x00HL${i}\x00`).join(placeholders[i]);
    }
    return result;
  },

  renderLearnTab() {
    const ov = this.calcOverall();
    const subj = this.ui.subject;
    const bank = this.banks[subj];
    const isWrong = this.ui.wrongModeActive;
    const isSummary = this.ui.summaryModeActive;
    const isSpecial = isWrong || isSummary;
    const lesson = bank.lessons.find((l) => l.id === this.ui.activeLessonId[subj]) || bank.lessons[0];
    const lst = this.getLessonStats(subj, lesson.id);
    const round = this.getActiveRound();

    // Subject Switcher (top)
    let html = `
      <div class="subj-switch">
        <button class="subj-btn pol ${!isSpecial && subj === 'politics' ? 'active' : ''}" onclick="App.switchSubject('politics')">
          <div class="s-top"><span>🚩 政治</span><span>${ov.pol.score}/150分</span></div>
          <div class="s-sub">已会 ${ov.pol.mastered}/${ov.pol.total} 题 · 错题 ${ov.pol.wrong}</div>
        </button>
        <button class="subj-btn chi ${!isSpecial && subj === 'chinese' ? 'active' : ''}" onclick="App.switchSubject('chinese')">
          <div class="s-top"><span>📚 语文</span><span>${ov.chi.score}/150分</span></div>
          <div class="s-sub">已会 ${ov.chi.mastered}/${ov.chi.total} 题 · 错题 ${ov.chi.wrong}</div>
        </button>
      </div>
    `;

    // Micro-Lesson Card (hidden only in wrong-book or summary focus mode)
    if (!isSpecial) {
      const stage = round?.stage || 'study';
      const studyList = (round && round.studyItems && round.studyItems.length)
        ? round.studyItems.map((it) => it.studyPoint).filter(Boolean)
        : lesson.points;
      const hasMacroFramework = (subj === 'politics' || lesson.id === 'chi-aw1' || lesson.id === 'chi-real25') && lesson.points && lesson.points.length > 0;
      const renderStudyRows = () => studyList.map((pt, idx) =>
        `<div class="point-row ${subj === 'chinese' ? 'chi' : ''}"><span class="point-num">${idx + 1}</span>${this.renderSemanticText(pt)}</div>`
      ).join('');

      if (stage === 'quiz' && this.ui.lessonCollapsed) {
        html += `
          <div class="card compact-lesson-bar">
            <div class="compact-lesson-title">${round?.isLessonReview ? '🔁 重刷中 · ' : ''}📖 ${this.esc(lesson.module)} · ${this.esc(lesson.title)}</div>
            <div class="lesson-actions">
              <button class="btn btn-outline btn-xs" onclick="App.ui.lessonCollapsed=false;App.render()">偷看本组重点 ▾</button>
              <button class="btn btn-soft btn-xs" onclick="App.openLessonPicker()">选课</button>
              <button class="btn btn-soft btn-xs" onclick="App.rotateLesson()">换一节</button>
            </div>
          </div>
        `;
      } else {
        const statusPillsHtml = lst.allDone
          ? `<span class="pill pill-gold">🏆 已满星通关 ${lst.mastered}/${lst.total}</span>`
          : (lst.allCleared
              ? `<span class="pill pill-ok">✅ 已过关 ${lst.passed}/${lst.total}</span><span class="pill">已会 ${lst.mastered}/${lst.total}</span>`
              : (lst.seen > 0
                  ? `<span class="pill pill-ok">过关 ${lst.passed}/${lst.total}</span>`
                  : `<span class="pill">共 ${lst.total} 题</span>`));
        const hasOtherLesson = bank.lessons.length > 1;
        html += `
          <div class="card ${this.ui.onlyHighlights ? 'only-hl' : ''}">
            <div class="lesson-head">
              <div class="lesson-head-main">
                <div class="flex-gap">
                  <span class="pill ${subj === 'politics' ? 'pill-blue' : 'pill-teal'}">${this.esc(lesson.module)}</span>
                  ${statusPillsHtml}
                  <span class="pill pill-blue">${stage === 'study' ? (round?.isLessonReview ? '重刷巩固' : '步骤 1/2 · 先背考点') : '步骤 2/2 · 刷题中'}</span>
                </div>
                <h2 class="lesson-title">${this.esc(lesson.title)}</h2>
              </div>
              <div class="lesson-actions">
                <button class="btn btn-soft btn-xs" onclick="App.openLessonPicker()">选课</button>
                <button class="btn btn-soft btn-xs" onclick="App.rotateLesson()">换一节</button>
              </div>
            </div>

            ${round?.isLessonReview && stage === 'study' ? `
              <div class="chapter-status-banner ${lst.allDone ? 'is-mastered' : 'is-cleared'}">
                <div class="row-main">${lst.allDone ? '🏆 本章已满星通关！当前为「重刷巩固」模式，随时可跳去其他章节。' : `✅ 本章全部题目已刷过关（已会 ${lst.mastered}/${lst.total}），当前为「重刷巩固」模式，变式再对即可冲满星！`}</div>
                ${hasOtherLesson ? `<button class="btn btn-primary btn-xs" onclick="App.goToNextLesson()">跳下一章 →</button>` : ''}
              </div>
            ` : ''}

            <div class="flex-gap" style="margin-bottom:8px;">
              <button class="btn ${this.ui.onlyHighlights ? 'btn-primary' : 'btn-outline'} btn-xs" onclick="App.ui.onlyHighlights=!App.ui.onlyHighlights;App.render()">
                ${this.ui.onlyHighlights ? '✓ 只看重点' : '只看重点'}
              </button>
              ${hasMacroFramework ? `
                <button class="btn ${this.ui.showFramework ? 'btn-primary' : 'btn-outline'} btn-xs" onclick="App.toggleFramework()">
                  ${this.ui.showFramework ? '收起本课框架 ▴' : `本课框架 (${lesson.points.length})`}
                </button>
              ` : ''}
              ${stage === 'quiz' ? `
                <button class="btn btn-outline btn-xs" onclick="App.ui.lessonCollapsed=true;App.render()">收起重点 ▴</button>
              ` : ''}
            </div>

            <div class="legend-strip">
              <span class="hl-b">蓝·核心题眼</span>
              <span class="hl-r">红·易错陷阱</span>
              <span class="hl-y">黄·时间数字</span>
              <span class="hl-g">绿·秒记口诀</span>
            </div>

            ${hasMacroFramework && this.ui.showFramework ? `
              <div class="study-section-label">🗂 本课知识框架速览</div>
              <div class="point-list">
                ${lesson.points.map((pt) => `<div class="point-row ${subj === 'chinese' ? 'chi' : ''}">${this.renderSemanticText(pt)}</div>`).join('')}
              </div>
            ` : ''}

            <div class="study-section-label">📌 ${round?.isLessonReview ? '本课复习考点' : '本组必背考点'}（共 ${studyList.length} 条，与下方考题 100% 一一对应）</div>
            <div class="point-list">
              ${renderStudyRows()}
            </div>
            ${lesson.mnemonic ? `<div class="mini-box mnemonic">💡 秒记口诀：${this.esc(lesson.mnemonic)}</div>` : ''}
            ${lesson.pitfall ? `<div class="mini-box pitfall">⚠️ 避坑提醒：${this.esc(lesson.pitfall)}</div>` : ''}
          </div>
        `;
      }

      if (stage === 'study' && round && round.items.length) {
        if (round.isLessonReview) {
          html += `
            <div class="card study-cta-card">
              <div style="font-size:13px;color:var(--muted);margin-bottom:10px;">
                重刷巩固模式 · 本章共 <strong style="color:var(--text)">${round.items.length}</strong> 题（自动切换变式与乱序）
              </div>
              <button class="btn ${subj === 'chinese' ? 'btn-chi' : 'btn-primary'} btn-block" style="padding:14px;font-size:15.5px;" onclick="App.startQuizStage()">
                🔁 开始重刷本章这 ${round.items.length} 题 →
              </button>
            </div>
          `;
        } else {
          const mixNote = round.comp.cMix > 0
            ? ` + 已学错题/巩固回炉 <strong>${round.comp.cMix}</strong> 题（绝不考未学新课）`
            : `（100% 紧扣上方刚背内容）`;
          html += `
            <div class="card study-cta-card">
              <div class="row-between" style="flex-wrap:wrap;margin-bottom:10px;">
                <div style="font-size:13px;color:var(--muted);flex:1;min-width:180px;">
                  本组共 <strong style="color:var(--text)">${round.items.length}</strong> 题：本课考点 <strong style="color:var(--text)">${round.comp.cLesson}</strong> 题${mixNote}
                </div>
                <button class="btn ${this.ui.mixReviewed ? 'btn-soft' : 'btn-outline'} btn-xs" onclick="App.toggleMixReviewed()">
                  ${this.ui.mixReviewed ? '✓ 穿插已学错题/巩固' : '仅刷本课（不穿插旧题）'}
                </button>
              </div>
              <button class="btn ${subj === 'chinese' ? 'btn-chi' : 'btn-primary'} btn-block" style="padding:14px;font-size:15.5px;" onclick="App.startQuizStage()">
                🚀 我背完了，开始刷这 ${round.items.length} 题 →
              </button>
            </div>
          `;
        }
        return html;
      }
    } else if (isSummary) {
      const poolNote = round.poolSize < SUMMARY_ROUND_SIZE
        ? `已会题池 ${round.poolSize} 题（变式/重复补齐 ${SUMMARY_ROUND_SIZE} 题）`
        : `已会题池 ${round.poolSize} 题（随机抽 ${SUMMARY_ROUND_SIZE} 题）`;
      html += `
        <div class="card" style="padding:10px 14px;display:flex;justify-content:space-between;align-items:center;gap:8px;">
          <div style="min-width:0;flex:1;">
            <div style="font-weight:800;font-size:14px;color:var(--primary);">⚡ 正在进行：${this.esc(round.title)}</div>
            <div style="font-size:11.5px;color:var(--muted);">${poolNote}</div>
          </div>
          <button class="btn btn-outline btn-xs" onclick="App.exitSpecialRoundToReview()">返回复习页</button>
        </div>
      `;
    } else {
      html += `
        <div class="card" style="padding:10px 14px;display:flex;justify-content:space-between;align-items:center;gap:8px;">
          <span style="font-weight:800;font-size:14px;color:var(--err);min-width:0;flex:1;">📕 正在进行：${this.esc(round.title)}</span>
          <button class="btn btn-outline btn-xs" onclick="App.exitSpecialRoundToReview()">返回复习页</button>
        </div>
      `;
    }

    // Inline Quiz Card (shown after tapping "我背完了，开始刷这 N 题" or in wrong-book drill)
    html += this.renderInlineRound(round);
    return html;
  },

  renderInlineRound(round) {
    if (!round || !round.items.length) {
      return `<div class="card center-pad">暂无可刷题目</div>`;
    }

    // Finished state
    if (round.index >= round.items.length) {
      const subj = this.ui.subject;
      const bank = this.banks[subj];
      const acc = Math.round((round.correctCount / round.items.length) * 100);
      const endScore = this.calcOverall().totalScore;
      const delta = endScore - (round.startScore || endScore);
      if (round.isSummaryRound) {
        return `
          <div class="card" style="text-align:center;padding:26px 16px;">
            <div style="font-size:44px;margin-bottom:6px;">${acc >= 85 ? '🏆' : '💪'}</div>
            <h3 style="margin:0 0 6px;font-size:18px;">${this.esc(round.subjectTitle)}已会小结 ${round.items.length} 题完成！</h3>
            <div style="font-size:13.5px;color:var(--muted);margin-bottom:10px;">
              答对 <strong style="color:var(--text)">${round.correctCount} / ${round.items.length}</strong>（${acc}%）
              · 查出遗忘回炉 <strong style="color:var(--err)">${round.forgotCount || 0}</strong> 题
            </div>
            <div class="score-delta-pill">
              预估总分：${endScore}/300 ${delta > 0 ? `(本组 +${delta} 分!)` : ''}
            </div>
            <div class="form-grid-2" style="gap:10px;">
              <button class="btn btn-outline" onclick="App.exitSpecialRoundToReview()">返回复习页</button>
              <button class="btn ${round.subject === 'chinese' ? 'btn-chi' : 'btn-primary'}" onclick="App.startSummaryRound('${round.subject}')">🔁 再随机抽 50 题</button>
            </div>
          </div>
        `;
      }
      if (!round.isWrongRound) {
        const lid = round.lessonId || this.ui.activeLessonId[subj];
        const st = this.getLessonStats(subj, lid);
        if (st.allDone || st.allCleared) {
          const nextId = this.pickNextLessonId(subj, lid);
          const nextLesson = bank.lessons.find((l) => l.id === nextId);
          const allSubjCleared = bank.lessons.every((l) => this.getLessonStats(subj, l.id).allCleared);
          const heading = st.allDone ? '🏆 本章已满星通关！' : '🎉 本章已全部过关！';
          const hint = allSubjCleared
            ? `🎊 本科全部 ${bank.lessons.length} 章都已刷过关！继续重刷变式冲击满星「已会」！`
            : `本章 ${st.passed}/${st.total} 题已全部过关（已会 ${st.mastered}/${st.total}）。下一章：${nextLesson.module} · ${nextLesson.title}`;
          return `
            <div class="card" style="text-align:center;padding:26px 16px;">
              <div style="font-size:44px;margin-bottom:6px;">${st.allDone ? '🏆' : '🎉'}</div>
              <h3 style="margin:0 0 6px;font-size:18px;">${heading}</h3>
              <div style="font-size:13.5px;color:var(--muted);margin-bottom:8px;">
                本组答对 <strong style="color:var(--text)">${round.correctCount} / ${round.items.length}</strong>（${acc}%）
                · 新点亮已会 <strong style="color:var(--warn)">${round.newlyMastered}</strong> 题
              </div>
              <div style="font-size:12.5px;color:var(--muted);margin-bottom:12px;">${this.esc(hint)}</div>
              <div class="score-delta-pill">
                预估总分：${endScore}/300 ${delta > 0 ? `(本组 +${delta} 分!)` : ''}
              </div>
              <button class="btn ${subj === 'chinese' ? 'btn-chi' : 'btn-primary'} btn-block" style="margin-bottom:10px;padding:13px;" onclick="App.goToNextLesson()">
                🚀 进入下一章：${this.esc(nextLesson.module)} →
              </button>
              <div class="form-grid-2" style="gap:10px;">
                <button class="btn btn-outline btn-sm" onclick="App.redrillCurrentLesson()">🔁 重刷本章巩固</button>
                <button class="btn btn-outline btn-sm" onclick="App.switchTab('review')">去复习页看星图</button>
              </div>
            </div>
          `;
        }
        const hint = `本章进度：已过关 ${st.passed}/${st.total} 题，还剩 ${st.unpassed} 题${st.wrong ? `（含 ${st.wrong} 道错题）` : ''}待过关。`;
        return `
          <div class="card" style="text-align:center;padding:26px 16px;">
            <div style="font-size:44px;margin-bottom:6px;">${acc >= 80 ? '🎉' : '💪'}</div>
            <h3 style="margin:0 0 6px;font-size:18px;">本组 ${round.items.length} 题打卡完成！</h3>
            <div style="font-size:13.5px;color:var(--muted);margin-bottom:10px;">
              答对 <strong style="color:var(--text)">${round.correctCount} / ${round.items.length}</strong>（${acc}%）
              · 新点亮已会 <strong style="color:var(--warn)">${round.newlyMastered}</strong> 题
            </div>
            <div style="font-size:12.5px;color:var(--muted);margin-bottom:12px;">${this.esc(hint)}</div>
            <div class="score-delta-pill">
              预估总分：${endScore}/300 ${delta > 0 ? `(本组 +${delta} 分!)` : ''}
            </div>
            <div class="form-grid-2" style="gap:10px;">
              <button class="btn btn-outline" onclick="App.switchTab('review')">去复习页看星图</button>
              <button class="btn ${subj === 'chinese' ? 'btn-chi' : 'btn-primary'}" onclick="App.startAnotherRound()">继续通关本章下一组 →</button>
            </div>
          </div>
        `;
      }
      return `
        <div class="card" style="text-align:center;padding:26px 16px;">
          <div style="font-size:44px;margin-bottom:6px;">${acc >= 80 ? '🎉' : '💪'}</div>
          <h3 style="margin:0 0 6px;font-size:18px;">错题回炉完成！</h3>
          <div style="font-size:13.5px;color:var(--muted);margin-bottom:12px;">
            答对 <strong style="color:var(--text)">${round.correctCount} / ${round.items.length}</strong>（${acc}%）
            · 新点亮已会 <strong style="color:var(--warn)">${round.newlyMastered}</strong> 题
          </div>
          <div class="score-delta-pill">
            预估总分：${endScore}/300 ${delta > 0 ? `(本组 +${delta} 分!)` : ''}
          </div>
          <div class="form-grid-2" style="gap:10px;">
            <button class="btn btn-outline" onclick="App.switchTab('review')">去复习页看星图</button>
            <button class="btn ${subj === 'chinese' ? 'btn-chi' : 'btn-primary'}" onclick="App.startAnotherRound()">再来一组 →</button>
          </div>
        </div>
      `;
    }

    const item = round.items[round.index];
    const p = this.getProg(item.qid);
    const pct = Math.round(((round.index + (round.answered ? 1 : 0)) / round.items.length) * 100);
    const keys = ['A', 'B', 'C', 'D'];

    const dotsHtml = [0, 1, 2].map((i) => {
      if (p.mastered || p.streak >= MASTER_STREAK) return '<span class="m-dot gold"></span>';
      if (i < p.streak) return '<span class="m-dot on"></span>';
      if (p.wrongCount > 0 && p.streak === 0 && i === 0) return '<span class="m-dot err"></span>';
      return '<span class="m-dot"></span>';
    }).join('');

    const kindPill = item.kind === 'summary'
      ? `<span class="pill pill-gold">⭐ 已会小结</span>`
      : (item.kind === 'wrong'
          ? `<span class="pill pill-err">🔁 错题回炉</span>`
          : (item.kind === 'cons' ? `<span class="pill pill-warn">⚡ 巩固抽考</span>` : `<span class="pill pill-ok">新学考点</span>`));

    return `
      <div class="card">
        <div class="quiz-meta-bar">
          <div class="flex-gap">
            <span style="font-weight:800;font-size:13.5px;">第 ${round.index + 1} / ${round.items.length} 题</span>
            ${kindPill}
            <span class="pill ${item.isVariant ? 'pill-gold' : 'pill-blue'}">${this.esc(item.tag)}</span>
            ${item.module ? `<span class="pill">${this.esc(item.module)}</span>` : ''}
          </div>
          <div class="flex-gap" style="font-size:11.5px;color:var(--muted);white-space:nowrap;flex-shrink:0;">
            <span class="dots-3">${dotsHtml}</span>
            <span>${p.mastered ? '已会' : `熟练 ${p.streak}/3`}</span>
          </div>
        </div>
        <div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>
        ${!round.isWrongRound && round.index === 0 ? `
          <div style="font-size:11.5px;color:var(--muted);margin-top:6px;">
            本组配比：本课 ${round.comp.cLesson} 题${round.comp.cMix > 0 ? ` · 已学回炉 ${round.comp.cMix} 题` : '（全部来自刚背考点）'}（选项每次自动乱序）
          </div>
        ` : ''}

        <div class="q-stem">${this.esc(item.stem)}</div>

        <div>
          ${item.options.map((opt, i) => {
            let cls = 'opt-btn';
            if (round.answered) {
              if (i === item.answerIndex) cls += ' correct';
              else if (i === round.chosenIdx) cls += ' wrong';
            }
            return `
              <button class="${cls}" ${round.answered ? 'disabled' : ''} onclick="App.answerOption(${i})">
                <span class="opt-key">${keys[i]}</span>
                <span style="flex:1;min-width:0;">${this.esc(opt)}</span>
              </button>
            `;
          }).join('')}
        </div>

        ${round.answered ? (() => {
          const isOk = round.chosenIdx === item.answerIndex;
          const statusMsg = isOk
            ? (round.justMasteredItem
                ? '🎉 熟练度 3/3，已归档到「已会」！'
                : (p.mastered
                    ? '⭐ 已掌握巩固成功（3/3 已会）'
                    : `熟练度 +1（当前 ${p.streak}/3）`))
            : (round.isSummaryRound
                ? '⚠️ 遗忘预警：已重新放回错题本，后续继续变式巩固'
                : '已收进错题本，后续会用变式再考你');
          return `
            <div class="feedback-box ${isOk ? 'ok' : 'err'}">
              <div class="fb-title" style="color:${isOk ? 'var(--ok)' : 'var(--err)'}">
                <span>${isOk ? '✅ 答对了！' : `❌ 答错了 · 应选 ${keys[item.answerIndex]}`}</span>
                <span style="font-size:11.5px;font-weight:700;">${statusMsg}</span>
              </div>
              <div>${this.esc(item.tip)}</div>
              ${item.source ? `<div style="font-size:11px;color:var(--muted);margin-top:4px;">来源：${this.esc(item.source)}</div>` : ''}
            </div>
            <button class="btn ${this.ui.subject === 'chinese' && !round.isWrongRound ? 'btn-chi' : 'btn-primary'} btn-block" style="margin-top:12px;padding:13px;" onclick="App.nextQuestion()">
              ${round.index + 1 < round.items.length ? '下一题 →' : '查看本组成绩与涨分 →'}
            </button>
          `;
        })() : ''}
      </div>
    `;
  },

  /* ---------------- TAB 2: REVIEW (预估分数进度 + 星图方格阵入口 + 错题本) ---------------- */
  renderReviewTab() {
    const ov = this.calcOverall();
    const plan = this.getPlanDay();
    const circ = 2 * Math.PI * 40;
    const scorePct = Math.min(1, ov.totalScore / 300);
    const dashOffset = circ * (1 - scorePct);
    const targetPct = Math.round((this.state.settings.targetScore || 240) / 300 * 100);
    const targetLblPct = Math.min(82, Math.max(18, targetPct));

    // Build compact preview grid (first 96 tiles sampled evenly across both subjects)
    const allIds = [...this.banks.politics.questions.map((q) => q.id), ...this.banks.chinese.questions.map((q) => q.id)];
    const step = Math.max(1, allIds.length / 96);
    const previewCells = [];
    for (let i = 0; i < 96 && Math.floor(i * step) < allIds.length; i++) {
      const qid = allIds[Math.floor(i * step)];
      previewCells.push(`<span class="m-cell ${this.cellStatusClass(qid)}"></span>`);
    }

    const wrongList = this.getWrongList();
    const archivedList = this.getArchivedList();

    return `
      <!-- Top Emotional-Value Estimated Score Hero Card -->
      <div class="card score-hero">
        <div class="score-top">
          <div class="ring-wrap">
            <svg viewBox="0 0 96 96">
              <circle cx="48" cy="48" r="40" fill="none" stroke="rgba(255,255,255,0.22)" stroke-width="8"></circle>
              <circle cx="48" cy="48" r="40" fill="none" stroke="#fde047" stroke-width="8" stroke-linecap="round"
                stroke-dasharray="${circ.toFixed(1)}" stroke-dashoffset="${dashOffset.toFixed(1)}"></circle>
            </svg>
            <div class="ring-center">
              <div class="ring-score">${ov.totalScore}</div>
              <div class="ring-max">满分 300</div>
            </div>
          </div>
          <div class="score-right">
            <div class="rank-tag">${ov.rank} · ${plan.preStart ? '明日 Day 1' : `Day ${plan.day}/60`}</div>
            <div class="score-msg">${ov.msg}</div>
            <div class="score-sub">今日已刷 ${ov.todayCount} 题 · 已点亮「已会」${ov.totalMastered} / ${ov.totalQs} 题</div>
          </div>
        </div>

        <div class="hero-bar-wrap">
          <div class="hero-bar">
            <div class="hero-bar-fill" style="width:${Math.round(scorePct * 100)}%"></div>
            <div class="hero-bar-target" style="left:${targetPct}%"></div>
          </div>
          <div class="hero-bar-lbls">
            <span>0 分</span>
            <span class="hero-bar-lbl-target" style="left:${targetLblPct}%">▲ 目标 ${this.state.settings.targetScore || 240}</span>
            <span>300</span>
          </div>
        </div>

        <div class="dual-bars">
          <div>
            <div class="row-between" style="margin-bottom:4px;"><span>🚩 政治预估</span><strong>${ov.pol.score} / 150</strong></div>
            <div class="hero-bar" style="height:6px;"><div class="hero-bar-fill" style="width:${Math.round(ov.pol.score/150*100)}%;background:#93c5fd;"></div></div>
          </div>
          <div>
            <div class="row-between" style="margin-bottom:4px;"><span>📚 语文预估</span><strong>${ov.chi.score} / 150</strong></div>
            <div class="hero-bar" style="height:6px;"><div class="hero-bar-fill" style="width:${Math.round(ov.chi.score/150*100)}%;background:#5eead4;"></div></div>
          </div>
        </div>
      </div>

      <!-- Standalone 50-Question Mastered Summary Mode (Politics & Chinese Separated) -->
      ${(() => {
        const polM = ov.pol.mastered;
        const chiM = ov.chi.mastered;
        const sr = this.ui.rounds.summary;
        const hasResume = sr && sr.index < sr.items.length;
        const polSub = polM === 0
          ? '暂无已会题（连对3次解锁）'
          : (polM < SUMMARY_ROUND_SIZE ? `已会 ${polM} 题 · 变式凑满50题` : `已会 ${polM} 题 · 随机抽50题`);
        const chiSub = chiM === 0
          ? '暂无已会题（连对3次解锁）'
          : (chiM < SUMMARY_ROUND_SIZE ? `已会 ${chiM} 题 · 变式凑满50题` : `已会 ${chiM} 题 · 随机抽50题`);
        return `
          <div class="card">
            <div style="margin-bottom:10px;">
              <div style="font-size:15.5px;font-weight:800;">⚡ 已会小结（随机 50 题）</div>
              <div style="font-size:12px;color:var(--muted);">仅从实时「已会」题库抽题，绝不含未会题；不足 50 题自动用变式补齐</div>
            </div>
            ${hasResume ? `
              <div class="summary-resume-bar">
                <span style="min-width:0;flex:1;">进行中：${this.esc(sr.title)}（第 ${sr.index + 1}/${sr.items.length} 题）</span>
                <button class="btn btn-primary btn-xs" onclick="App.resumeSummaryRound()">继续刷 →</button>
              </div>
            ` : ''}
            <div class="form-grid-2" style="gap:10px;">
              <button class="summary-subj-btn pol" ${polM === 0 ? 'disabled' : ''} onclick="App.startSummaryRound('politics')">
                <div class="s-sum-top">🚩 政治 50 题</div>
                <div class="s-sum-sub">${polSub}</div>
              </button>
              <button class="summary-subj-btn chi" ${chiM === 0 ? 'disabled' : ''} onclick="App.startSummaryRound('chinese')">
                <div class="s-sum-top">📚 语文 50 题</div>
                <div class="s-sum-sub">${chiSub}</div>
              </button>
            </div>
          </div>
        `;
      })()}

      <!-- Visualized Mastery Star Matrix Entry Card -->
      <div class="card" style="cursor:pointer;" onclick="App.ui.matrixOpen=true;App.render()">
        <div class="row-between">
          <div class="row-main">
            <div style="font-size:15.5px;font-weight:800;">✨ 知识点星图方格阵（已会模型）</div>
            <div style="font-size:12px;color:var(--muted);">每连对 3 次点亮一颗金格并自动归档 · 当前 ${ov.totalMastered}/${ov.totalQs}</div>
          </div>
          <span class="btn btn-soft btn-xs">展开全部 ›</span>
        </div>
        <div class="matrix-preview">${previewCells.join('')}</div>
        <div class="flex-gap" style="font-size:11px;color:var(--muted);">
          <span><span class="m-cell s-mastered" style="display:inline-block;width:9px;height:9px;vertical-align:middle"></span> 已会</span>
          <span><span class="m-cell s-l2" style="display:inline-block;width:9px;height:9px;vertical-align:middle"></span> 2/3</span>
          <span><span class="m-cell s-l1" style="display:inline-block;width:9px;height:9px;vertical-align:middle"></span> 1/3</span>
          <span><span class="m-cell s-wrong" style="display:inline-block;width:9px;height:9px;vertical-align:middle"></span> 错题</span>
          <span><span class="m-cell s-unseen" style="display:inline-block;width:9px;height:9px;vertical-align:middle"></span> 未学</span>
        </div>
      </div>

      <!-- Wrong Book (Sorted strictly by wrongCount DESC; auto-archives at 3/3) -->
      <div class="card">
        <div class="row-between" style="margin-bottom:8px;">
          <div class="row-main">
            <div style="font-size:16px;font-weight:800;">📕 错题本（${wrongList.length} 题待消灭）</div>
            <div style="font-size:12px;color:var(--muted);">错得越多排越前 · 连续答对 3 次自动移出归档</div>
          </div>
          <button class="btn btn-err btn-xs" ${wrongList.length ? '' : 'disabled style="opacity:0.45"'} onclick="App.startWrongRound()">专项刷错题</button>
        </div>

        <div class="flex-gap" style="margin-bottom:10px;">
          <button class="btn ${this.ui.wrongFilterSubj === 'all' ? 'btn-primary' : 'btn-outline'} btn-xs" onclick="App.ui.wrongFilterSubj='all';App.render()">全部</button>
          <button class="btn ${this.ui.wrongFilterSubj === 'politics' ? 'btn-primary' : 'btn-outline'} btn-xs" onclick="App.ui.wrongFilterSubj='politics';App.render()">政治</button>
          <button class="btn ${this.ui.wrongFilterSubj === 'chinese' ? 'btn-chi' : 'btn-outline'} btn-xs" onclick="App.ui.wrongFilterSubj='chinese';App.render()">语文</button>
        </div>

        ${wrongList.length === 0 ? `
          <div style="text-align:center;padding:24px 12px;color:var(--muted);font-size:13.5px;">
            🎊 错题本干干净净！去「学习」页继续刷 15 题吧。
          </div>
        ` : wrongList.slice(0, 40).map(({ q, p }) => {
          const profLabel = p.streak === 0 ? '待攻克 0/3' : `巩固中 ${p.streak}/3`;
          const profClass = p.streak === 0 ? 'pill-err' : (p.streak === 1 ? 'pill-warn' : 'pill-ok');
          return `
            <div class="wrong-item">
              <div class="wrong-top">
                <div class="flex-gap">
                  <span class="pill ${q.subject === 'politics' ? 'pill-blue' : 'pill-teal'}">${q.subject === 'politics' ? '政治' : '语文'}</span>
                  <span class="pill pill-err">错 ${p.wrongCount} 次</span>
                  <span class="pill ${profClass}">${profLabel}</span>
                </div>
                <span class="dots-3">
                  <span class="m-dot ${p.streak >= 1 ? 'on' : 'err'}"></span>
                  <span class="m-dot ${p.streak >= 2 ? 'on' : ''}"></span>
                  <span class="m-dot ${p.streak >= 3 ? 'gold' : ''}"></span>
                </span>
              </div>
              <div class="wrong-stem">${this.esc(q.stem)}</div>
              <div class="wrong-foot">
                <span style="min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${this.esc(q.module)}</span>
                <button class="btn btn-primary btn-xs" onclick="App.startWrongRound('${q.id}')">变式重练</button>
              </div>
            </div>
          `;
        }).join('')}

        ${wrongList.length > 40 ? `<div style="text-align:center;font-size:12px;color:var(--muted);padding:6px;">仅展示最需优先消灭的前 40 题，避免界面臃肿。</div>` : ''}

        <!-- Collapsed Archive Toggle -->
        <div style="border-top:1px dashed var(--border);margin-top:10px;padding-top:10px;text-align:center;">
          <button class="btn btn-soft btn-sm btn-block" onclick="App.ui.showArchived=!App.ui.showArchived;App.render()">
            ${this.ui.showArchived ? '收起' : '查看'}已归档到「已会」（${archivedList.length} 题）
          </button>
        </div>

        ${this.ui.showArchived ? `
          <div style="margin-top:10px;">
            ${archivedList.length === 0 ? `<div style="text-align:center;font-size:12.5px;color:var(--muted);padding:10px;">暂未有归档题目，答对 3 次后会自动出现在这里！</div>` : archivedList.slice(0, 30).map(({ q }) => `
              <div style="padding:8px 10px;border-bottom:1px solid var(--border);font-size:13px;display:flex;justify-content:space-between;gap:8px;align-items:center;">
                <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">⭐ ${this.esc(q.stem)}</span>
                <span class="pill pill-gold">已会</span>
              </div>
            `).join('')}
          </div>
        ` : ''}
      </div>
    `;
  },

  cellStatusClass(qid) {
    const p = this.state.progress[qid];
    if (!p || p.attempts === 0) return 's-unseen';
    if (p.mastered || p.streak >= MASTER_STREAK) return 's-mastered';
    if (p.streak === 2) return 's-l2';
    if (p.streak === 1) return 's-l1';
    return 's-wrong';
  },

  renderMatrixView() {
    const ov = this.calcOverall();
    const list = [];
    for (const subj of ['politics', 'chinese']) {
      if (this.ui.matrixSubj !== 'all' && this.ui.matrixSubj !== subj) continue;
      for (const q of this.banks[subj].questions) {
        const cls = this.cellStatusClass(q.id);
        if (this.ui.matrixFilter === 'mastered' && cls !== 's-mastered') continue;
        if (this.ui.matrixFilter === 'learning' && cls !== 's-l1' && cls !== 's-l2') continue;
        if (this.ui.matrixFilter === 'wrong' && cls !== 's-wrong') continue;
        if (this.ui.matrixFilter === 'unseen' && cls !== 's-unseen') continue;
        list.push({ q, cls });
      }
    }

    return `
      <div class="card">
        <div class="row-between" style="margin-bottom:10px;flex-wrap:wrap;">
          <button class="btn btn-outline btn-xs" onclick="App.ui.matrixOpen=false;App.render()">← 返回复习</button>
          <span style="font-weight:800;font-size:15px;">✨ 星图方格阵（${ov.totalMastered}/${ov.totalQs} 已会）</span>
        </div>

        <div class="flex-gap" style="margin-bottom:8px;">
          <button class="btn ${this.ui.matrixSubj === 'all' ? 'btn-primary' : 'btn-outline'} btn-xs" onclick="App.ui.matrixSubj='all';App.render()">全部科目</button>
          <button class="btn ${this.ui.matrixSubj === 'politics' ? 'btn-primary' : 'btn-outline'} btn-xs" onclick="App.ui.matrixSubj='politics';App.render()">政治</button>
          <button class="btn ${this.ui.matrixSubj === 'chinese' ? 'btn-chi' : 'btn-outline'} btn-xs" onclick="App.ui.matrixSubj='chinese';App.render()">语文</button>
        </div>

        <div class="flex-gap" style="margin-bottom:10px;">
          <button class="btn ${this.ui.matrixFilter === 'all' ? 'btn-soft' : 'btn-outline'} btn-xs" onclick="App.ui.matrixFilter='all';App.render()">全部</button>
          <button class="btn ${this.ui.matrixFilter === 'mastered' ? 'btn-soft' : 'btn-outline'} btn-xs" onclick="App.ui.matrixFilter='mastered';App.render()">🟡 已会</button>
          <button class="btn ${this.ui.matrixFilter === 'learning' ? 'btn-soft' : 'btn-outline'} btn-xs" onclick="App.ui.matrixFilter='learning';App.render()">🟢 巩固中</button>
          <button class="btn ${this.ui.matrixFilter === 'wrong' ? 'btn-soft' : 'btn-outline'} btn-xs" onclick="App.ui.matrixFilter='wrong';App.render()">🔴 错题</button>
          <button class="btn ${this.ui.matrixFilter === 'unseen' ? 'btn-soft' : 'btn-outline'} btn-xs" onclick="App.ui.matrixFilter='unseen';App.render()">⚪ 未学</button>
        </div>

        <div style="font-size:12px;color:var(--muted);margin-bottom:6px;">当前筛选 ${list.length} 格（点击任意格子可立即重练该题）：</div>
        <div class="matrix-full">
          ${list.map(({ q, cls }) => `<button class="m-cell ${cls}" title="${this.esc(q.stem)}" onclick="App.startWrongRound('${q.id}')"></button>`).join('')}
        </div>
      </div>
    `;
  },

  /* ---------------- Modals: Lesson Picker & Settings / Cloud Sync ---------------- */
  openLessonPicker() {
    const subj = this.ui.subject;
    const bank = this.banks[subj];
    const statsList = bank.lessons.map((l) => this.getLessonStats(subj, l.id));
    const clearedCount = statsList.filter((s) => s.allCleared).length;
    const masteredCount = statsList.filter((s) => s.allDone).length;
    const totalLessons = bank.lessons.length;
    const sumPct = Math.round((clearedCount / Math.max(1, totalLessons)) * 100);
    const root = document.getElementById('modal-root');
    root.innerHTML = `
      <div class="modal-backdrop" onclick="if(event.target===this)App.closeModal()">
        <div class="modal-sheet">
          <div class="modal-head">
            <h3 class="modal-title">选择${bank.title}微课单元</h3>
            <button class="btn btn-outline btn-xs" onclick="App.closeModal()">关闭</button>
          </div>
          <div class="picker-summary">
            <div class="row-between" style="font-size:12.5px;color:var(--muted);">
              <span>已刷过关 <strong style="color:var(--text)">${clearedCount} / ${totalLessons}</strong> 章 · 满星通关 <strong style="color:var(--warn)">${masteredCount}</strong> 章</span>
              <span style="font-weight:700;color:var(--text)">${sumPct}%</span>
            </div>
            <div class="mini-bar-track"><div class="mini-bar-fill" style="width:${sumPct}%"></div></div>
          </div>
          ${bank.lessons.map((l, idx) => {
            const st = statsList[idx];
            const active = l.id === this.ui.activeLessonId[subj];
            const pct = Math.round((st.passed / Math.max(1, st.total)) * 100);
            const prefix = st.allDone ? '🏆 ' : (st.allCleared ? '✅ ' : (st.seen > 0 ? '📖 ' : ''));
            const sub = st.allDone
              ? `已满星通关 · ${st.mastered}/${st.total} 题已会 · 点击可重刷`
              : (st.allCleared
                  ? `已刷过关 ${st.passed}/${st.total} · 已会 ${st.mastered}/${st.total} · 点击可重刷`
                  : (st.seen > 0
                      ? `已过关 ${st.passed}/${st.total} 题${st.wrong ? ` · 错题 ${st.wrong}` : ''} · 已会 ${st.mastered}/${st.total}`
                      : `共 ${st.total} 题 · 未开始`));
            const pillHtml = st.allDone
              ? `<span class="pill pill-gold">🏆 已通关${active ? '·当前' : ''}</span>`
              : (st.allCleared
                  ? `<span class="pill pill-ok">✅ 已过关${active ? '·当前' : ''}</span>`
                  : (active
                      ? `<span class="pill pill-blue">当前学习</span>`
                      : (st.seen > 0
                          ? `<span class="pill pill-warn">进行中</span>`
                          : `<span class="pill">开始学</span>`)));
            const rowCls = `lesson-pick-item ${active ? 'active' : ''} ${st.allDone ? 'is-mastered' : (st.allCleared ? 'is-cleared' : '')}`;
            const barCls = st.allDone ? 'is-gold' : (st.allCleared ? 'is-ok' : '');
            return `
              <div onclick="App.selectLesson('${l.id}')" class="${rowCls}">
                <div class="row-main">
                  <div style="font-weight:700;font-size:14px;">${prefix}${this.esc(l.module)} · ${this.esc(l.title)}</div>
                  <div style="font-size:12px;color:var(--muted);">${sub}</div>
                  <div class="mini-bar-track"><div class="mini-bar-fill ${barCls}" style="width:${pct}%"></div></div>
                </div>
                ${pillHtml}
              </div>
            `;
          }).join('')}
        </div>
      </div>
    `;
  },

  openSettingsModal() {
    const cfg = this.state.syncConfig;
    const s = this.state.settings;
    const lastSync = cfg.lastSyncAt ? new Date(cfg.lastSyncAt).toLocaleString() : '尚未同步';
    const root = document.getElementById('modal-root');
    root.innerHTML = `
      <div class="modal-backdrop" onclick="if(event.target===this)App.closeModal()">
        <div class="modal-sheet">
          <div class="modal-head">
            <h3 class="modal-title">⚙️ 设置与云端同步</h3>
            <button class="btn btn-outline btn-xs" onclick="App.closeModal()">关闭</button>
          </div>

          <div class="settings-top-grid">
            <div class="field">
              <label>60天开始日期（Day 1）</label>
              <input type="date" class="input" id="set-start" value="${s.startDate}" />
            </div>
            <div class="field">
              <label>目标总分（满分300）</label>
              <input type="number" class="input" id="set-target" min="150" max="300" value="${s.targetScore}" />
            </div>
          </div>

          <div style="border-top:1px dashed var(--border);margin:8px 0 12px;padding-top:12px;">
            <div style="font-weight:800;font-size:14px;margin-bottom:6px;">☁️ GitHub 私有 Gist 双端自动同步</div>
            <div style="font-size:12px;color:var(--muted);margin-bottom:8px;">
              只需填一次带 <code>gist</code> 权限的 GitHub Token。本新版使用独立文件名 <code>${GIST_FILENAME}</code>，不会和旧网站进度冲突！
            </div>
            <div class="field">
              <label>GitHub Token (ghp_...)</label>
              <input type="password" class="input" id="set-token" placeholder="粘贴 Token..." value="${this.escAttr(cfg.token)}" />
            </div>
            <div class="field">
              <div class="row-between" style="margin-bottom:4px;">
                <label style="margin:0;">Gist ID（首次留空，自动查找/创建）</label>
                ${cfg.gistId ? `<button class="btn btn-soft btn-xs" type="button" onclick="navigator.clipboard?.writeText('${this.escAttr(cfg.gistId)}').then(()=>App.showToast('已复制 Gist ID'))">复制ID</button>` : ''}
              </div>
              <input type="text" class="input" id="set-gist" placeholder="留空即可" value="${this.escAttr(cfg.gistId)}" />
            </div>
            <div style="font-size:11.5px;color:var(--muted);margin-bottom:10px;">上次同步：${lastSync}</div>
          </div>

          <div class="form-grid-2" style="margin-bottom:10px;">
            <button class="btn btn-outline btn-sm" onclick="App.saveSettings(false)">保存设置</button>
            <button class="btn btn-primary btn-sm" onclick="App.saveSettings(true)">保存并立即同步</button>
          </div>

          <div class="form-grid-2" style="padding-top:10px;border-top:1px dashed var(--border);">
            <button class="btn btn-soft btn-xs" onclick="App.exportJson()">⬇️ 导出备份</button>
            <label class="btn btn-soft btn-xs" style="cursor:pointer;">
              ⬆️ 导入备份
              <input type="file" accept=".json" style="display:none" onchange="App.importJson(event)" />
            </label>
          </div>
          <div style="margin-top:8px;text-align:center;">
            <button class="btn btn-outline btn-xs" style="color:var(--err);border-color:var(--err)" onclick="App.resetAllProgress()">重置全部学习进度</button>
          </div>
        </div>
      </div>
    `;
  },

  async saveSettings(doSync) {
    this.state.settings.startDate = document.getElementById('set-start').value || '2026-12-25';
    this.state.settings.targetScore = Math.max(150, Math.min(300, parseInt(document.getElementById('set-target').value, 10) || 240));
    this.state.settings.updatedAt = Date.now();
    this.state.syncConfig.token = document.getElementById('set-token').value.trim();
    this.state.syncConfig.gistId = document.getElementById('set-gist').value.trim();
    this.saveLocal(false);
    this.closeModal();
    this.render();
    if (doSync && this.state.syncConfig.token) {
      await this.syncGist(true);
    } else {
      this.showToast('设置已保存');
    }
  },

  resetAllProgress() {
    if (!confirm('确定清空本地所有做题、错题与已会进度吗？建议先导出备份！')) return;
    this.state.progress = {};
    this.state.dailyLogs = {};
    this.ui.rounds = { politics: null, chinese: null, wrong: null, summary: null };
    this.ui.wrongModeActive = false;
    this.ui.summaryModeActive = false;
    this.ensureActiveLessons();
    this.buildRound(this.ui.subject);
    this.saveLocal();
    this.closeModal();
    this.render();
    this.showToast('已重置进度');
  },

  closeModal() {
    const r = document.getElementById('modal-root');
    if (r) r.innerHTML = '';
  },

  /* ---------------- GitHub Private Gist Sync ---------------- */
  setupSyncListeners() {
    window.addEventListener('online', () => {
      this.updateHeader();
      if (this.state.syncConfig.token) this.syncGist(false);
    });
    window.addEventListener('offline', () => this.updateHeader());
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && this.state.syncConfig.token && navigator.onLine) {
        this.syncGist(false);
      }
    });
  },

  scheduleSync() {
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.syncTimer = setTimeout(() => {
      if (navigator.onLine && this.state.syncConfig.token) {
        this.syncGist(false);
      }
    }, 2000);
  },

  async syncGist(showMsg) {
    const token = this.state.syncConfig.token;
    if (!token || !navigator.onLine) return;
    const headers = {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`
    };
    try {
      let gistId = this.state.syncConfig.gistId;
      let remote = null;
      if (!gistId) {
        const res = await fetch('https://api.github.com/gists?per_page=100', { headers });
        if (!res.ok) throw new Error('Token 无效或缺少 gist 权限');
        const list = await res.json();
        const hit = list.find((g) => g.files && g.files[GIST_FILENAME]);
        if (hit) gistId = hit.id;
      }
      if (gistId) {
        const r = await fetch(`https://api.github.com/gists/${gistId}`, { headers });
        if (r.ok) {
          const g = await r.json();
          const f = g.files && g.files[GIST_FILENAME];
          if (f && f.content) remote = JSON.parse(f.content);
        }
      }
      if (remote) {
        const sc = { ...this.state.syncConfig };
        this.state = this.mergeState(this.state, remote);
        this.state.syncConfig = sc;
      }
      const payload = {
        settings: this.state.settings,
        progress: this.state.progress,
        dailyLogs: this.state.dailyLogs
      };
      const body = JSON.stringify({
        description: '专升本60天轻冲刺双端同步数据',
        public: false,
        files: { [GIST_FILENAME]: { content: JSON.stringify(payload) } }
      });
      const pushRes = await fetch(gistId ? `https://api.github.com/gists/${gistId}` : 'https://api.github.com/gists', {
        method: gistId ? 'PATCH' : 'POST',
        headers,
        body
      });
      if (!pushRes.ok) throw new Error('推送失败: ' + pushRes.status);
      const out = await pushRes.json();
      this.state.syncConfig.gistId = out.id;
      this.state.syncConfig.lastSyncAt = Date.now();
      this.state.syncConfig.pendingPush = false;
      this.saveLocal(false);
      this.applyTheme();
      this.render();
      if (showMsg) this.showToast('☁️ 双端同步成功！');
    } catch (e) {
      if (showMsg) alert('同步出错：' + e.message);
    }
  },

  exportJson() {
    const blob = new Blob([JSON.stringify(this.state, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `专升本60天进度备份_${this.todayKey()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  },

  importJson(ev) {
    const file = ev.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const inc = JSON.parse(e.target.result);
        const sc = { ...this.state.syncConfig };
        this.state = this.mergeState(this.state, inc);
        this.state.syncConfig = sc;
        this.saveLocal();
        this.applyTheme();
        this.closeModal();
        this.render();
        this.showToast('✅ 备份已合并导入！');
      } catch (_) {
        alert('文件格式有误');
      }
    };
    reader.readAsText(file);
  },

  registerSW() {
    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
  },

  esc(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  },
  escAttr(s) {
    return this.esc(s).replace(/'/g, '&#39;');
  }
};

window.addEventListener('DOMContentLoaded', () => App.init());
