import { after } from 'node:test';

/**
 * Keeps the test process running until its tests have ended. Node.js 22 cancels a test when nothing but timers that do not
 * keep the process running is left.
 */
export function keepAlive() {
  const timer = setInterval(() => {}, 1_000);
  after(() => {clearInterval(timer);});
}
