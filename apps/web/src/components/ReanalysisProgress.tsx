import { useEffect, useRef, useState } from 'react';
import { BarChart3, FileText, LoaderCircle, Sparkles } from 'lucide-react';
import type { AnimationItem } from 'lottie-web';
import './ReanalysisProgress.css';

const steps = ['核对研究问题', '刷新多源检索', '整理检索来源', '生成最新报告'];

export default function ReanalysisProgress({
  query,
  step,
  message,
}: {
  query: string;
  step: number;
  message: string;
}) {
  const container = useRef<HTMLDivElement>(null);
  const [animationReady, setAnimationReady] = useState(false);
  const [animationFailed, setAnimationFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    let animation: AnimationItem | undefined;
    const motion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    const updateMotion = () => {
      if (motion?.matches) animation?.goToAndStop(0, true);
      else animation?.play();
    };
    void Promise.all([
      import('lottie-web/build/player/lottie_svg'),
      fetch('/assets/reanalysis-loading.json', {
        signal: controller.signal,
      }).then((response) => {
        if (!response.ok) throw new Error('Animation unavailable');
        return response.json();
      }),
    ])
      .then(([{ default: lottie }, animationData]) => {
        if (controller.signal.aborted || !container.current) return;
        animation = lottie.loadAnimation({
          container: container.current,
          renderer: 'svg',
          loop: true,
          autoplay: !motion?.matches,
          animationData,
        });
        animation.addEventListener('DOMLoaded', () => {
          if (!controller.signal.aborted) setAnimationReady(true);
          updateMotion();
        });
        motion?.addEventListener('change', updateMotion);
      })
      .catch(() => {
        if (!controller.signal.aborted) setAnimationFailed(true);
      });
    return () => {
      controller.abort();
      motion?.removeEventListener('change', updateMotion);
      animation?.destroy();
    };
  }, []);

  return (
    <section
      className="reanalysis-progress"
      aria-label="重新分析进度"
      aria-busy="true"
    >
      <div className="reanalysis-animation" aria-hidden="true">
        <div ref={container} />
        {(!animationReady || animationFailed) && (
          <div className="reanalysis-animation-fallback">
            <div className="reanalysis-orbit reanalysis-orbit-outer" />
            <div className="reanalysis-orbit reanalysis-orbit-inner" />
            <span className="reanalysis-float reanalysis-float-file">
              <FileText size={22} />
            </span>
            <span className="reanalysis-float reanalysis-float-chart">
              <BarChart3 size={22} />
            </span>
            <span className="reanalysis-core">
              <Sparkles size={34} />
            </span>
          </div>
        )}
      </div>
      <span className="reanalysis-badge">初步检索 · 重新分析</span>
      <h2>正在重新分析</h2>
      <p className="reanalysis-description">
        围绕“{query}”重新检索与整理来源，完成后将自动更新结果。
      </p>
      <div
        className="reanalysis-track"
        role="progressbar"
        aria-label="重新分析阶段"
        aria-valuemin={0}
        aria-valuemax={4}
        aria-valuenow={step}
        aria-valuetext={`阶段 ${step + 1}/4：${steps[step]}`}
      >
        <span style={{ width: `${15 + step * 23}%` }} />
      </div>
      <p className="reanalysis-message" role="status" aria-live="polite">
        <LoaderCircle className="spin" size={16} />
        {message}
      </p>
      <ol className="reanalysis-steps" aria-label="重新分析流程">
        {steps.map((label, index) => (
          <li
            key={label}
            className={index < step ? 'done' : index === step ? 'active' : ''}
            aria-current={index === step ? 'step' : undefined}
          >
            <i aria-hidden="true" />
            <span>{label}</span>
          </li>
        ))}
      </ol>
      <small>沿用当前检索模式与条件 · 保留原来源和勾选状态</small>
    </section>
  );
}
