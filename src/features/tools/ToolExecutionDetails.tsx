import { Component, createRef, type ReactNode } from 'react';
import { captureScrollPosition, disclosureScroller } from '../preserveScrollPosition';

type Props = { count: number; selectedExecutionId: string | null; children: ReactNode };
type Snapshot = (() => void) | null;

// Read the old DOM only when calls are added. A layout effect would already
// see the new rows, and a snapshot cached on scroll can be stale on resize.
export class ToolExecutionDetails extends Component<Props, {}, Snapshot> {
  private readonly root = createRef<HTMLDivElement>();

  getSnapshotBeforeUpdate(previous: Props): Snapshot {
    const root = this.root.current;
    if (!root || previous.count >= this.props.count ||
      previous.selectedExecutionId !== this.props.selectedExecutionId) return null;
    const scroller = disclosureScroller(root);
    if (!scroller) return null;
    const viewport = scroller.getBoundingClientRect();
    const box = root.getBoundingClientRect();
    if (box.bottom <= viewport.top || box.top >= viewport.bottom) return null;
    const visible = (row: HTMLElement) => {
      const rect = row.getBoundingClientRect();
      return rect.bottom > viewport.top && rect.top < viewport.bottom;
    };
    let anchor = root.querySelector<HTMLElement>('.tool-execution-detail.expanded');
    if (!anchor || !visible(anchor)) {
      // At the start of the list, let the reader see incoming actions.
      if (box.top >= viewport.top) return null;
      anchor = Array.from(root.querySelectorAll<HTMLElement>('[data-execution-id], [data-branch-id]')).find(visible) ?? null;
    }
    if (!anchor) return null;
    const restore = captureScrollPosition(scroller, anchor);
    // A sole batch can gain a sibling, remounting its steps under a toggle.
    const id = anchor.dataset.executionId;
    return () => restore(!anchor.isConnected && id
      ? root.querySelector<HTMLElement>(`[data-execution-id="${CSS.escape(id)}"]`) : null);
  }

  componentDidUpdate(_previous: Props, _state: {}, restore: Snapshot) {
    restore?.();
  }

  render() {
    return <div className="tool-execution-details" ref={this.root}>{this.props.children}</div>;
  }
}
