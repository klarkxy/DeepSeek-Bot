// Accessible body-portaled dialog matching `@deepseek-ai/dsh-client-ui-primitives` `Modal`.
// Kept in its own module so desktop cold-start builds lazy-alias it via `modal-lazy.js`.
import { Fragment, createElement as h, useRef } from 'react'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { CloseIcon } from '../../../ds-bot/src/client/icons.js'
import { Dialog } from '../../../ds-bot/src/client/ui/dialog.js'

export function Modal({
  open,
  onClose,
  title,
  closeLabel,
  description,
  children,
  footer,
  className,
  contentClassName,
  onKeyDownCapture,
  headless = false,
  backdropBlur = true,
  shortcutModal,
  tone,
}) {
  const dialogRef = useRef(null)
  const active = Boolean(open)
  if (!active) return null

  const closeText = closeLabel || t('Close')
  const dialogClass = ['dsb-modal-dialog', !headless && tone === 'warning' ? 'is-warning' : '', className].filter(Boolean).join(' ')
  const contentClass = ['dsb-modal-content', contentClassName].filter(Boolean).join(' ')

  return h(Dialog, {
    open: active,
    portal: true,
    focusTrap: true,
    autoFocus: false,
    dialogRef,
    label: title,
    variant: 'modal', scrim: 'blur',
    scrimStyle: backdropBlur ? undefined : { backdropFilter: 'none', WebkitBackdropFilter: 'none' },
    className: dialogClass,
    dataAttrs: shortcutModal !== undefined ? { 'data-shortcut-modal': shortcutModal } : null,
    onKeyDownCapture,
    onClose,
  },
  headless
    ? children
    : h(Fragment, null,
      h('div', { className: contentClass },
        h('div', { className: 'dsb-modal-header' },
          h('h2', { className: 'dsb-modal-title' }, title),
          h('button', {
            type: 'button',
            className: 'bt-icon-btn dsb-modal-close',
            'aria-label': closeText,
            title: closeText,
            onClick: () => onClose?.(),
          }, h(CloseIcon))),
        description !== undefined && description !== ''
          ? h('p', { className: 'dsb-modal-desc' }, description)
          : null,
        children !== undefined ? h('div', { className: 'dsb-modal-body' }, children) : null),
      footer !== undefined ? h('div', { className: 'dsb-modal-footer' }, footer) : null))
}
