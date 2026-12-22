import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import './styles.css';

const sourceLanguages = ['AUTO', 'ZH', 'AR', 'BG', 'CS', 'DA', 'DE', 'EL', 'EN', 'ES', 'ET', 'FI', 'FR', 'HU', 'ID', 'IT', 'JA', 'KO', 'LT', 'LV', 'NB', 'NL', 'PL', 'PT', 'RO', 'RU', 'SK', 'SL', 'SV', 'TR', 'UK'];

const targetLanguages = ['ZH', 'ZH-HANS', 'ZH-HANT', 'AR', 'BG', 'CS', 'DA', 'DE', 'EL', 'EN', 'EN-GB', 'EN-US', 'ES', 'ET', 'FI', 'FR', 'HU', 'ID', 'IT', 'JA', 'KO', 'LT', 'LV', 'NB', 'NL', 'PL', 'PT', 'PT-BR', 'PT-PT', 'RO', 'RU', 'SK', 'SL', 'SV', 'TR', 'UK'];

/* 内联 SVG 图标（Lucide 风格，stroke=currentColor，跟随主题色）
 * 避免用 emoji 作功能图标（跨平台样式不一致） */
const Icon = ({ name, size = 16, className = '' }) => {
    const paths = {
        history: <><path d="M3 3v5h5" /><path d="M3.05 13A9 9 0 1 0 6 5.3L3 8" /><path d="M12 7v5l4 2" /></>,
        speaker: <><path d="M11 5L6 9H2v6h4l5 4V5z" /><path d="M15.54 8.46a5 5 0 0 1 0 7.07" /><path d="M19.07 4.93a10 10 0 0 1 0 14.14" /></>,
        x: <><path d="M18 6L6 18" /><path d="M6 6l12 12" /></>,
        swap: <><path d="M17 1l4 4-4 4" /><path d="M3 5h18" /><path d="M7 23l-4-4 4-4" /><path d="M21 19H3" /></>,
        translate: <><path d="M4 5h7" /><path d="M9 3v2c0 4.97-1 8-4 10" /><path d="M5 9c0 4 2 7 6 9" /><path d="M14 5l5 14" /><path d="M12 11h7" /></>,
    };
    return (
        <svg className={`icon ${className}`} width={size} height={size} viewBox="0 0 24 24" fill="none"
             stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
             aria-hidden="true" focusable="false">
            {paths[name]}
        </svg>
    );
};

const App = () => {
    const { t, i18n } = useTranslation();
    const [text, setText] = useState('');
    const [translatedText, setTranslatedText] = useState('');
    const [sourceLang, setSourceLang] = useState('AUTO');
    const [targetLang, setTargetLang] = useState('ZH');
    const [inputCharCount, setInputCharCount] = useState(0);
    const [outputCharCount, setOutputCharCount] = useState(0);
    const [message, setMessage] = useState('');
    const [isError, setIsError] = useState(false);
    const [loading, setLoading] = useState(false);
    const [isAuthenticated, setIsAuthenticated] = useState(false);
    const [password, setPassword] = useState('');
    const [autoTranslate, setAutoTranslate] = useState(true);
    const [historyOpen, setHistoryOpen] = useState(false);
    const [history, setHistory] = useState([]);
    // 点词查译：{ word: 源词, target: 单译结果 }
    const [wordLookup, setWordLookup] = useState(null);
    const wordTimerRef = useRef(null);
    const wordLookupRef = useRef(null);
    const [detectedLanguage, setDetectedLanguage] = useState('');
    const [isComposing, setIsComposing] = useState(false);
    /* 上次翻译的引擎与耗时，用于在界面上确认接口实际走的哪条链路 */
    const [engineInfo, setEngineInfo] = useState(null);
    const translateTimerRef = useRef(null);
    /* 流式请求控制：中断旧请求 + 丢弃过期响应 */
    const abortRef = useRef(null);
    const requestIdRef = useRef(0);
    
    const inputRef = useRef(null);
    const outputRef = useRef(null);

    useEffect(() => {
        if (!process.env.REACT_APP_PASSWORD) {
            setIsAuthenticated(true);
        }
        
        // Load translation history from localStorage
        const savedHistory = localStorage.getItem('translationHistory');
        if (savedHistory) {
            try {
                setHistory(JSON.parse(savedHistory));
            } catch (e) {
                console.error('Failed to parse history:', e);
                localStorage.removeItem('translationHistory');
            }
        }
    }, []);

    useEffect(() => {
        // Save history to localStorage whenever it changes
        localStorage.setItem('translationHistory', JSON.stringify(history));
    }, [history]);

    /* useCallback 包裹：否则每次渲染都会重建，连带 handleTranslate 失效，
       自动翻译的防抖定时器会被反复重置而永不触发 */
    const saveToHistory = useCallback((sourceText, translatedText, sourceLang, targetLang, detectedLang) => {
        if (!sourceText.trim() || !translatedText.trim()) return;

        const newHistoryItem = {
            id: Date.now(),
            sourceText: sourceText,
            translatedText: translatedText,
            sourceLang: sourceLang === 'AUTO' ? (detectedLang || 'AUTO') : sourceLang,
            targetLang: targetLang,
            timestamp: new Date().toISOString()
        };

        setHistory(prev => {
            // 与上一条完全相同的翻译不重复入栈（防抖 + 流式收尾会触发两次）
            const head = prev[0];
            if (head && head.sourceText === sourceText && head.targetLang === targetLang && head.translatedText === translatedText) {
                return prev;
            }
            return [newHistoryItem, ...prev].slice(0, 50);
        });
    }, []);

    /* 公共翻译请求：整段与点词复用同一套 fetch + 解析逻辑
     * onDelta 传入时走 SSE 流式，逐片段回调；否则返回一次性 JSON。 */
    const translateText = useCallback(async (inputText, srcLang, tgtLang, options = {}) => {
        const { onDelta, signal, stream = false } = options;

        const body = { text: inputText, target_lang: tgtLang };
        if (srcLang && srcLang !== 'AUTO') {
            body.source_lang = srcLang;
        }
        if (stream) body.stream = true;

        const headers = { 'Content-Type': 'application/json' };
        if (password) {
            headers['X-Auth-Password'] = password;
        }

        const response = await fetch('/api/translate', {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            signal
        });

        const contentType = response.headers.get('Content-Type') || '';

        /* SSE：逐事件解析，delta 片段即时回调 */
        if (stream && response.ok && contentType.includes('text/event-stream') && response.body) {
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';
            let full = '';
            let meta = { code: 200, data: '' };

            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                /* 归一化 CRLF：反代（nginx/CF）可能把换行改写成 \r\n，
                   那样 'data: x\r\n\r\n' 里就找不到 '\n\n' 分隔符了 */
                buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');

                const events = buffer.split('\n\n');
                buffer = events.pop() || '';

                for (const event of events) {
                    for (const line of event.split('\n')) {
                        const trimmed = line.trim();
                        if (!trimmed.startsWith('data:')) continue;
                        const raw = trimmed.slice(5).trim();
                        if (!raw) continue;
                        let obj;
                        try {
                            obj = JSON.parse(raw);
                        } catch (e) {
                            continue;
                        }
                        if (obj.error) throw new Error(obj.error);
                        if (obj.delta) {
                            full += obj.delta;
                            if (onDelta) onDelta(obj.delta, full);
                        }
                        if (obj.done) {
                            meta = {
                                code: 200,
                                data: obj.data != null ? obj.data : full,
                                detected_language: obj.detected_language || '',
                                engine: obj.engine,
                                model: obj.model,
                                elapsed_ms: obj.elapsed_ms,
                                chunks: obj.chunks
                            };
                        }
                    }
                }
            }

            if (meta.data === '') meta.data = full;
            return meta;
        }

        /* JSON 回退路径 */
        const rawText = await response.text();
        let data;
        try {
            data = JSON.parse(rawText);
        } catch (parseError) {
            // 保留原始响应片段便于诊断，交由调用方处理
            throw new Error('non-json:' + rawText.slice(0, 200));
        }
        return data;
    }, [password]);

    /* 流式翻译：逐片段渲染，新请求自动中断旧请求，避免竞态串台 */
    const handleTranslate = useCallback(async () => {
        const input = text.trim();
        if (!input) return;

        if (abortRef.current) abortRef.current.abort();
        const controller = new AbortController();
        abortRef.current = controller;
        requestIdRef.current += 1;
        const requestId = requestIdRef.current;

        const isStale = () => requestId !== requestIdRef.current;

        setLoading(true);
        /* 不在这里清空译文：等首个 delta 到达时整体替换，
           避免流式开始前输出框闪一下空白 */

        try {
            const data = await translateText(input, sourceLang, targetLang, {
                stream: true,
                signal: controller.signal,
                onDelta: (delta, full) => {
                    if (isStale()) return;
                    setTranslatedText(full);
                    setOutputCharCount(full.length);
                }
            });

            if (isStale()) return;

            if (data.code === 200 && data.data) {
                setTranslatedText(data.data);
                setOutputCharCount(data.data.length);
                setMessage(t('translationSuccess'));
                setIsError(false);
                setEngineInfo({
                    engine: data.engine || '',
                    model: data.model || '',
                    cached: !!data.cached,
                    elapsed: typeof data.elapsed_ms === 'number' ? data.elapsed_ms : null,
                    chunks: data.chunks || 1
                });

                const detected = data.detected_language || '';
                if (sourceLang === 'AUTO' && detected) {
                    setDetectedLanguage(detected);
                    saveToHistory(input, data.data, sourceLang, targetLang, detected);
                } else {
                    saveToHistory(input, data.data, sourceLang, targetLang);
                }
            } else {
                const errMsg = data.snippet ? `${data.message} ${data.snippet}` : data.message;
                setMessage(errMsg || t('translationFailed'));
                setIsError(true);
            }

            setTimeout(() => {
                setMessage('');
            }, 3000);
        } catch (error) {
            if (error && error.name === 'AbortError') return;
            console.error('翻译请求错误:', error);
            if (isStale()) return;
            /* 把服务端给的真实原因显示出来。以前一律吞成「网络错误」，
               结果 Index 挂了、Google 又 429 时，用户只看到一句无用的提示。 */
            const detail = error && error.message ? error.message : '';
            setMessage(detail && !detail.startsWith('non-json:')
                ? `${t('translationFailed')} ${detail}`
                : t('translationError'));
            setIsError(true);
            setTimeout(() => {
                setMessage('');
            }, 8000);
        } finally {
            if (!isStale()) setLoading(false);
        }
    }, [text, targetLang, sourceLang, t, saveToHistory, translateText]);

    useEffect(() => {
        if (autoTranslate && !isComposing && text.trim()) {
            clearTimeout(translateTimerRef.current);
            translateTimerRef.current = setTimeout(() => {
                handleTranslate();
            }, 700);  // 固定防抖延迟
        }
        return () => clearTimeout(translateTimerRef.current);
    }, [text, autoTranslate, isComposing, handleTranslate]);

    const handleTextChange = (e) => {
        setText(e.target.value);
        setInputCharCount(e.target.value.length);
        // 文本变化时清除旧的点词释义与未决请求，并失效同词守卫
        clearTimeout(wordTimerRef.current);
        setWordLookup(null);
        wordLookupRef.current = null;
        // 立即中断在途流式请求：否则旧译文会在防抖窗口内继续写进输出框
        requestIdRef.current += 1;
        if (abortRef.current) {
            abortRef.current.abort();
            abortRef.current = null;
        }
        // 被中断的请求不会再走 finally，这里手动收尾，否则按钮永久禁用
        setLoading(false);
    };

    /* textarea 自适应高度：内容增长时自动变高 */
    const autoResize = (el) => {
        if (!el) return;
        el.style.height = 'auto';
        el.style.height = el.scrollHeight + 'px';
    };

    /* 光标所在单词提取 + 防抖单译
     * 点词是次要功能：不做流式、失败静默，且与主翻译共用同一代理但走缓存，
     * 避免用户反复点同一个词时重复消耗上游配额。 */
    const handleWordSelect = (e) => {
        const el = e.target;
        const start = el.selectionStart;
        const value = el.value || '';
        if (!value.trim() || start === null) return;
        /* 有选区时说明用户在选词，不是移动光标，不触发点词 */
        if (el.selectionEnd !== start) return;

        /* 向前后扩展取当前词（空格/标点分隔） */
        const before = value.slice(0, start);
        const after = value.slice(start);
        const leftMatch = before.match(/[\w\u00C0-\u024F\u4e00-\u9FFF]+$/);
        const rightMatch = after.match(/^[\w\u00C0-\u024F\u4e00-\u9FFF]+/);
        const word = (leftMatch ? leftMatch[0] : '') + (rightMatch ? rightMatch[0] : '');
        if (!word) return;
        /* 单字符 / 纯数字 / 纯标点没有查询价值，省一次请求 */
        if (word.length < 2 || /^[\d\s]+$/.test(word)) return;
        /* 已经是目标语言时点词没有意义 */
        if (word === wordLookupRef.current) return;

        clearTimeout(wordTimerRef.current);
        wordTimerRef.current = setTimeout(async () => {
            try {
                const data = await translateText(word, sourceLang, targetLang);
                if (data && data.code === 200 && data.data) {
                    wordLookupRef.current = word;
                    setWordLookup({ word, target: data.data });
                }
            } catch (err) {
                /* 静默失败，不打扰用户 */
            }
        }, 450);
    };

    const handleComposition = (e) => {
        if (e.type === 'compositionstart') {
            setIsComposing(true);
        } else if (e.type === 'compositionend') {
            // 结束 IME 编辑后，更新 state 为最终确认文本
            setIsComposing(false);
            const confirmedText = e.target.value;
            setText(confirmedText);
            setInputCharCount(confirmedText.length);
        }
    };

    const handleKeyDown = (e) => {
        // Ctrl+Enter 触发手动翻译
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            clearTimeout(translateTimerRef.current);
            handleTranslate();
        }
    };

    /* 内容变化（输入/翻译/交换/历史载入/清空）后同步自适应高度 */
    useEffect(() => {
        autoResize(inputRef.current);
        autoResize(outputRef.current);
    }, [text, translatedText]);

    /* 卸载时清理点词防抖定时器，并中断进行中的流式请求 */
    useEffect(() => () => {
        clearTimeout(wordTimerRef.current);
        clearTimeout(translateTimerRef.current);
        if (abortRef.current) abortRef.current.abort();
    }, []);

    useEffect(() => {
        // 首先尝试从localStorage获取用户之前选择的语言
        const savedLanguage = localStorage.getItem('uiLanguage');
        
        if (savedLanguage && ['zh', 'de', 'en'].includes(savedLanguage)) {
            i18n.changeLanguage(savedLanguage);
        } else {
            // 如果没有保存的语言，则从浏览器设置中检测
            const userLang = navigator.language || navigator.userLanguage;
            let detectedLang = 'en'; // 默认为英语
            
            // 处理常见的中文变体
            if (userLang.startsWith('zh')) {
                detectedLang = 'zh';
            } 
            // 处理常见的德语变体
            else if (userLang.startsWith('de')) {
                detectedLang = 'de';
            }
            // 处理常见的英语变体
            else if (userLang.startsWith('en')) {
                detectedLang = 'en';
            }
            
            i18n.changeLanguage(detectedLang);
            // 保存检测到的语言
            localStorage.setItem('uiLanguage', detectedLang);
        }
    }, [i18n]);

    useEffect(() => {
        // 在输入框失焦时进行最终翻译
        const handleBlur = () => {
            if (autoTranslate) {
                clearTimeout(translateTimerRef.current);
                handleTranslate();
            }
        };
        
        // 输入框获得焦点时的处理
        const handleFocus = () => {
            // 可以在这里添加其他逻辑
        };
        
        // 添加事件监听
        const inputElement = inputRef.current;
        if (inputElement) {
            inputElement.addEventListener('blur', handleBlur);
            inputElement.addEventListener('focus', handleFocus);
        }
        
        return () => {
            // 清除事件监听
            if (inputElement) {
                inputElement.removeEventListener('blur', handleBlur);
                inputElement.removeEventListener('focus', handleFocus);
            }
        };
    }, [autoTranslate, inputRef, handleTranslate]);

    const handleOutputChange = (e) => {
        setTranslatedText(e.target.value);
        setOutputCharCount(e.target.value.length);
    };

    const handleCopy = (textToCopy) => {
        navigator.clipboard.writeText(textToCopy)
            .then(() => {
                setMessage(t('copySuccess'));
                setIsError(false);
            })
            .catch(() => {
                setMessage(t('copyFailed'));
                setIsError(true);
            });

        setTimeout(() => {
            setMessage('');
        }, 2000);
    };
    
    const handleSpeak = (text, lang) => {
        if ('speechSynthesis' in window) {
            const utterance = new SpeechSynthesisUtterance(text);
            
            // Set the language - simplify the language code if needed
            let langCode = lang;
            if (langCode.includes('-')) {
                // For languages like ZH-HANS, use just the first part
                langCode = langCode.split('-')[0].toLowerCase();
            } else {
                langCode = langCode.toLowerCase();
            }
            
            utterance.lang = langCode;
            speechSynthesis.speak(utterance);
        }
    };

    const handleSwapLanguages = () => {
        if (sourceLang !== 'AUTO' && targetLang !== 'AUTO') {
            const tempLang = sourceLang;
            setSourceLang(targetLang);
            setTargetLang(tempLang);
            
            // Also swap the text
            setTranslatedText(text);
            setText(translatedText);
            setInputCharCount(translatedText.length);
            setOutputCharCount(text.length);
        }
    };

    const handlePasswordSubmit = () => {
        if (!process.env.REACT_APP_PASSWORD || password === process.env.REACT_APP_PASSWORD) {
            setIsAuthenticated(true);
        } else {
            setMessage(t('wrongPassword'));
            setIsError(true);
            setTimeout(() => {
                setMessage('');
            }, 2000);
        }
    };

    const changeLanguage = (event) => {
        const newLang = event.target.value;
        i18n.changeLanguage(newLang);
        localStorage.setItem('uiLanguage', newLang);
    };
    
    const loadFromHistory = (item) => {
        setText(item.sourceText);
        setTranslatedText(item.translatedText);
        setInputCharCount(item.sourceText.length);
        setOutputCharCount(item.translatedText.length);
        setSourceLang(item.sourceLang === 'AUTO' ? 'AUTO' : item.sourceLang);
        setTargetLang(item.targetLang);
        setHistoryOpen(false);
    };
    
    const clearHistory = () => {
        if (window.confirm(t('clearHistoryConfirm'))) {
            setHistory([]);
            localStorage.removeItem('translationHistory');
        }
    };
    
    const clearText = (field) => {
        if (field === 'input') {
            setText('');
            setInputCharCount(0);
        } else {
            setTranslatedText('');
            setOutputCharCount(0);
        }
    };

    if (!isAuthenticated) {
        return (
            <div className="password-container">
                <h1>Mitchll LibreTranslator</h1>
                <input
                    type="password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder={t('enterPassword')}
                    onKeyDown={(e) => e.key === 'Enter' && handlePasswordSubmit()}
                />
                <button onClick={handlePasswordSubmit}>{t('submit')}</button>
                {message && (
                    <div className={`message ${isError ? 'error' : 'success'}`}>
                        {message}
                    </div>
                )}
            </div>
        );
    }

    return (
        <div className="container">
            <div className="app-header">
                <h1 className="app-title">
                    <span className="app-title-mark" aria-hidden="true"><Icon name="swap" size={20} /></span>
                    <span>Mitchll LibreTranslator</span>
                </h1>
                <div className="app-controls">
                    <div className="language-switcher">
                        <label>Lang:</label>
                        <select onChange={changeLanguage} value={i18n.language}>
                            <option value="en">English</option>
                            <option value="zh">中文</option>
                            <option value="de">Deutsch</option>
                        </select>
                    </div>
                    <div className="auto-translate">
                        <label>
                            <input
                                type="checkbox"
                                checked={autoTranslate}
                                onChange={(e) => setAutoTranslate(e.target.checked)}
                            />
                            {t('autoTranslate')}
                        </label>
                    </div>
                </div>
            </div>
            
            <div className="features-bar">
                <button 
                    className="feature-button" 
                    onClick={() => setHistoryOpen(true)}
                    title={t('history')}
                >
                    <span className="feature-icon"><Icon name="history" /></span> {t('history')}
                </button>
                {/* Additional feature buttons could be added here */}
            </div>
            
            <div className="workspace">
                <div className="language-selection">
                    <select value={sourceLang} onChange={(e) => setSourceLang(e.target.value)}>
                    {sourceLanguages.map(langCode => (
                        <option key={langCode} value={langCode}>
                            {langCode === 'AUTO' ? t('sourceLanguages.AUTO') : t(`sourceLanguages.${langCode}`)}
                        </option>
                    ))}
                </select>
                <button onClick={handleSwapLanguages} className="swap-button" title={t('swapLanguages')} aria-label={t('swapLanguages')}><Icon name="swap" size={18} /></button>
                <select value={targetLang} onChange={(e) => setTargetLang(e.target.value)}>
                    {targetLanguages.map(langCode => (
                        <option key={langCode} value={langCode}>
                            {t(`targetLanguages.${langCode}`)}
                        </option>
                    ))}
                </select>
            </div>
            
            <div className="text-areas">
                <div className="textarea-container">
                    <div className="textarea-header">
                        <div className="textarea-header-language">
                            {sourceLang === 'AUTO' ? t('sourceLanguages.AUTO') : t(`sourceLanguages.${sourceLang}`)}
                            {sourceLang === 'AUTO' && detectedLanguage && ` (${t(`sourceLanguages.${detectedLanguage}`)})` }
                        </div>
                        <div className="textarea-actions">
                            {autoTranslate && (
                                <div className="translation-pending-indicator" title={t('translating')}>⋯</div>
                            )}
                            <button 
                                className="action-button" 
                                onClick={() => handleSpeak(text, detectedLanguage || sourceLang)}
                                title={t('speak')}
                                aria-label={t('speak')}
                                disabled={!text.trim()}
                            >
                                <Icon name="speaker" size={15} />
                            </button>
                            <button 
                                className="action-button" 
                                onClick={() => clearText('input')} 
                                title={t('clearText')}
                                aria-label={t('clearText')}
                                disabled={!text.trim()}
                            >
                                <Icon name="x" size={15} />
                            </button>
                        </div>
                    </div>
                    <textarea
                        ref={inputRef}
                        value={text}
                        onChange={handleTextChange}
                        onInput={(e) => autoResize(e.target)}
                        onCompositionStart={handleComposition}
                        onCompositionEnd={handleComposition}
                        onKeyDown={handleKeyDown}
                        onSelect={handleWordSelect}
                        placeholder={t('inputPlaceholder')}
                    />
                    <div className="info-bar">
                        <div className="char-count">{t('charCount')}: {inputCharCount}</div>
                        <button 
                            onClick={() => handleCopy(text)} 
                            className="copy-button" 
                            disabled={!text.trim()}
                        >
                            {t('copy')}
                        </button>
                    </div>
                </div>
                
                <div className="textarea-container">
                    <div className="textarea-header">
                        <div className="textarea-header-language">
                            {t(`targetLanguages.${targetLang}`)}
                        </div>
                        <div className="textarea-actions">
                            <button 
                                className="action-button" 
                                onClick={() => handleSpeak(translatedText, targetLang)}
                                title={t('speak')}
                                aria-label={t('speak')}
                                disabled={!translatedText.trim()}
                            >
                                <Icon name="speaker" size={15} />
                            </button>
                            <button 
                                className="action-button" 
                                onClick={() => clearText('output')}
                                title={t('clearText')}
                                aria-label={t('clearText')}
                                disabled={!translatedText.trim()}
                            >
                                <Icon name="x" size={15} />
                            </button>
                        </div>
                    </div>
                    {wordLookup && (
                        <div className="word-lookup" role="status" aria-live="polite">
                            <span className="word-lookup-word">{wordLookup.word}</span>
                            <span className="word-lookup-caret" aria-hidden="true">→</span>
                            <span className="word-lookup-target">{wordLookup.target}</span>
                            <button
                                className="word-lookup-close"
                                onClick={() => setWordLookup(null)}
                                aria-label={t('clearText')}
                            ><Icon name="x" size={12} /></button>
                        </div>
                    )}
                    <textarea
                        ref={outputRef}
                        value={translatedText}
                        onChange={handleOutputChange}
                        onInput={(e) => autoResize(e.target)}
                        placeholder={t('outputPlaceholder')}
                    />
                    <div className="info-bar">
                        <div className="char-count">{t('charCount')}: {outputCharCount}</div>
                        <div className="info-bar-right">
                            {engineInfo && engineInfo.engine && (
                                <span
                                    className="engine-badge"
                                    title={[
                                        `engine: ${engineInfo.engine}`,
                                        engineInfo.model ? `model: ${engineInfo.model}` : '',
                                        engineInfo.elapsed != null ? `elapsed: ${engineInfo.elapsed}ms` : '',
                                        engineInfo.chunks > 1 ? `chunks: ${engineInfo.chunks}` : '',
                                        engineInfo.cached ? 'cache: hit' : ''
                                    ].filter(Boolean).join('\n')}
                                >
                                    {engineInfo.cached ? `${engineInfo.engine} · cache` : engineInfo.engine}
                                    {engineInfo.elapsed != null && !engineInfo.cached ? ` · ${(engineInfo.elapsed / 1000).toFixed(2)}s` : ''}
                                </span>
                            )}
                            <button
                                onClick={() => handleCopy(translatedText)}
                                className="copy-button"
                                disabled={!translatedText.trim()}
                            >
                                {t('copy')}
                            </button>
                        </div>
                    </div>
                </div>
            </div>
            
            <div className="translate-wrap">
                <button 
                    onClick={handleTranslate} 
                    disabled={loading || !text.trim()} 
                    className="translate-button"
                >
                    <span className="translate-button-icon"><Icon name="translate" size={17} /></span>
                    {loading ? t('translating') : t('translate')}
                </button>
            </div>
            </div>{/* workspace */}
            
            {message && (
                <div className={`message ${isError ? 'error' : 'success'}`}>
                    {message}
                </div>
            )}
            
            <footer className="footer">
                <span className="footer-copyright">© {new Date().getFullYear()} Mitchll LibreTranslator</span>
                <span className="footer-sep" aria-hidden="true">·</span>
                <a href="https://github.com/Mitchll1214/LibreTranslator" target="_blank" rel="noopener noreferrer" className="footer-link">GitHub</a>
            </footer>
            
            {/* History Panel */}
            <div className={`history-panel ${historyOpen ? 'open' : ''}`}>
                <div className="history-header">
                    <h2 className="history-title">{t('history')}</h2>
                    <button className="close-history" onClick={() => setHistoryOpen(false)}>×</button>
                </div>
                <div className="history-items">
                    {history.length > 0 ? (
                        <>
                            {history.map(item => (
                                <div 
                                    key={item.id} 
                                    className="history-item" 
                                    onClick={() => loadFromHistory(item)}
                                >
                                    <div className="history-item-text">{item.sourceText}</div>
                                    <div className="history-item-translation">{item.translatedText}</div>
                                    <div className="history-item-langs">
                                        {item.sourceLang === 'AUTO' ? t('sourceLanguages.AUTO') : t(`sourceLanguages.${item.sourceLang}`)} → {t(`targetLanguages.${item.targetLang}`)}
                                    </div>
                                </div>
                            ))}
                            <button className="clear-history" onClick={clearHistory}>
                                {t('clearHistory')}
                            </button>
                        </>
                    ) : (
                        <div className="history-empty">
                            {t('noHistory')}
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
};

export default App;
