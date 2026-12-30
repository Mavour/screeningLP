import { animate as transition } from 'motion/mini';
import { animate } from 'animejs';

const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const ease = [.22, 1, .36, 1];

export function enter(element) {
  if (element && !reducedMotion.matches) {
    transition(element, { opacity: [.75, 1], transform: ['translateY(4px)', 'translateY(0px)'] },
      { duration: .22, ease });
  }
}

export function updateBars(bars, previous) {
  if (reducedMotion.matches) return;
  bars.forEach(bar => {
    const from = previous.get(bar.dataset.bucket);
    const to = Number(bar.dataset.level);
    if (from != null && from !== to) animate(bar, { scaleY: [from, to], duration: 320, ease: 'outCubic' });
  });
}
