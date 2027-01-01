// Adapted from @klarkxy/dsh-deep-view (Apache-2.0), dsh-plugins e8cff88.
import React, { Fragment, useState } from 'react'
import { askName } from '../followup.js'

export function AskButton({ ask, element, t, className }) {
  if (ask === undefined || element.label.trim() === '') return null
  return <button
    type="button"
    className={className === undefined ? 'dvui-ask' : 'dvui-ask ' + className}
    aria-label={askName(element, t)}
    onClick={() => { ask(element) }}
  >{t('Ask this')}</button>
}

// Keep the table's data columns intact. A single selected row owns the action.
// Preserve native links, keyboard navigation, and text selection in cells.
export function useRowFollowup(ask, t) {
  const [selected, setSelected] = useState(null)
  return (index, element, cells, span, highlight = false) => {
    const enabled = !!ask && element.label.trim() !== ''
    const expanded = enabled && selected === index
    const toggle = () => setSelected(prev => prev === index ? null : index)
    return <Fragment key={index}>
      <tr data-highlight={(highlight || expanded) ? '' : undefined} tabIndex={enabled ? 0 : undefined}
        aria-expanded={enabled ? expanded : undefined}
        onClick={enabled ? event => {
          if (event.target.closest('a,button,input,select,textarea,summary') || window.getSelection()?.isCollapsed === false) return
          toggle()
        } : undefined}
        onKeyDown={enabled ? event => {
          if (event.target !== event.currentTarget) return
          if (event.key === 'Escape') setSelected(null)
          if (event.key !== 'Enter' && event.key !== ' ') return
          event.preventDefault()
          if (!event.repeat) toggle()
        } : undefined}>
        {cells}
      </tr>
      {expanded && <tr className="dvui-row-action"><td colSpan={span}>
        <AskButton ask={ask} element={element} t={t} />
      </td></tr>}
    </Fragment>
  }
}
