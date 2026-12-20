import { Injectable, inject } from '@angular/core'
import { SheetService } from '../../shared/ui/sheet/sheet.service'

/**
 * Opens the "Pending" sheet, the changes the server refused, from the
 * header or from a screen that marks one of them. The sheet loads when it
 * is asked for, so whoever opens it carries none of it.
 */
@Injectable({ providedIn: 'root' })
export class PendingSheetOpener {
  private readonly sheets = inject(SheetService)
  private opening = false

  /** A second tap while the sheet loads opens nothing more. `host` is who asks: see `keepFocus`. */
  async open(host: HTMLElement): Promise<void> {
    if (this.opening) {
      return
    }
    this.opening = true
    try {
      const { PendingSheet } = await import('../../features/pending/pending.sheet')
      this.sheets.open(PendingSheet).closed.subscribe(() => this.keepFocus(host))
    } finally {
      this.opening = false
    }
  }

  /**
   * The sheet gives the focus back to the control that opened it. With the
   * last change settled that control is gone: the host's first one takes it.
   */
  keepFocus(host: HTMLElement): void {
    setTimeout(() => {
      const { activeElement, body } = host.ownerDocument
      if (!activeElement || activeElement === body) {
        host.querySelector<HTMLElement>('a[href], button')?.focus()
      }
    })
  }
}
