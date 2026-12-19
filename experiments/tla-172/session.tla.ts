let fixed = false
let queued = true
let running = false
let launchFailed = false
let starts = 0
let reports = 0
let manual = 0
let restarted = false

export function start() {
  if (starts === 0 && queued) {
    running = true
    starts++
  }
}

export function failBeforeDispatch() {
  if (running) {
    running = false
    launchFailed = queued
    reports++
  }
}

export function success() {
  if (running) {
    queued = false
    running = false
  }
}

export function passiveRestart() {
  if (!running && starts > 0 && !restarted) {
    restarted = true
    if (queued && !(fixed && launchFailed)) {
      running = true
      starts++
    }
  }
}

export function manualRetry() {
  if (!running && queued && starts > 0 && manual === 0) {
    manual++
    running = true
    starts++
  }
}

export const noUnrequestedRetry = () => starts <= 1 + manual
