import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { PopupApp } from '../../src/popup/PopupApp';
import { DEFAULT_SETTINGS } from '../../src/shared/types/settings';

describe('PopupApp', () => {
  let sendMessageMock: ReturnType<typeof vi.fn>;
  let tabsQueryMock: ReturnType<typeof vi.fn>;
  let tabsSendMessageMock: ReturnType<typeof vi.fn>;
  let tabsCreateMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    sendMessageMock = vi.fn(async (req: { type: string }) => {
      if (req.type === 'GET_SETTINGS') return { ok: true, data: DEFAULT_SETTINGS };
      if (req.type === 'GET_STATS') {
        return {
          ok: true,
          data: { wordCount: 8, senseCount: 11, sentenceCount: 4, dueSentenceCount: 2 },
        };
      }
      if (req.type === 'SAVE_SETTINGS') return { ok: true, data: DEFAULT_SETTINGS };
      return { ok: true, data: true };
    });
    tabsQueryMock = vi.fn().mockResolvedValue([{ id: 10, url: 'https://example.com/article' }]);
    tabsSendMessageMock = vi.fn().mockResolvedValue({
      bilingualEnabled: false,
      scannedCount: 3,
      domain: 'example.com',
    });
    tabsCreateMock = vi.fn().mockResolvedValue({});

    vi.stubGlobal('chrome', {
      runtime: { sendMessage: sendMessageMock },
      tabs: {
        query: tabsQueryMock,
        sendMessage: tabsSendMessageMock,
        create: tabsCreateMock,
      },
      commands: {
        getAll: vi.fn().mockResolvedValue([
          { name: 'open-dialog-bubble', shortcut: 'Alt+Q', description: '唤出对话气泡' },
          { name: 'toggle-bilingual', shortcut: 'Alt+T', description: '双语对照' },
        ]),
      },
    });
  });

  it('toggles bilingual translation, displays calm counts, and opens Quiet Study', async () => {
    render(<PopupApp />);

    await waitFor(() => {
      expect(screen.getByText('8')).toBeInTheDocument();
      expect(screen.getByText('4')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /双语对照翻译/ }));
    expect(tabsSendMessageMock).toHaveBeenCalledWith(10, { type: 'TOGGLE_BILINGUAL' });

    fireEvent.click(screen.getByRole('button', { name: /打开安静书房/ }));
    expect(sendMessageMock).toHaveBeenCalledWith({ type: 'OPEN_STUDY_TAB', hash: 'puzzle' });
  });

  it('shows calm notice on restricted browser pages while keeping Quiet Study accessible', async () => {
    tabsQueryMock.mockResolvedValue([{ id: 1, url: 'chrome://extensions/' }]);

    render(<PopupApp />);

    await waitFor(() => {
      expect(screen.getByText(/浏览器内置页面暂不支持/)).toBeInTheDocument();
    });

    const studyBtn = screen.getByRole('button', { name: /打开安静书房/ });
    expect(studyBtn).toBeEnabled();
    fireEvent.click(studyBtn);
    expect(sendMessageMock).toHaveBeenCalledWith({ type: 'OPEN_STUDY_TAB', hash: 'puzzle' });
  });
});
