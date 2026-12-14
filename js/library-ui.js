//js/library-ui.js
// Library page + "Add to playlist" picker wiring.
import { LibraryStore, tracksToCsv, playlistsToCsv, csvToTracks, downloadTextFile, snapshotTrack } from './library.js';
import { showNotification } from './downloads.js';
import { getTrackTitle, getTrackArtists } from './utils.js';

export function initLibrary({ ui, player, api }) {
    const store = new LibraryStore();
    window.yukeLibraryStore = store;

    const folderForm = document.getElementById('library-new-folder-form');
    const playlistForm = document.getElementById('library-new-playlist-form');
    const importInput = document.getElementById('library-import-file');
    const exportAllBtn = document.getElementById('library-export-all-btn');
    const content = document.getElementById('library-content');
    const pickerModal = document.getElementById('library-picker-modal');
    const pickerList = document.getElementById('library-picker-list');
    const pickerTrack = document.getElementById('library-picker-track');
    const pickerClose = document.getElementById('library-picker-close');

    const refresh = () => ui.renderLibraryPage(store);

    folderForm?.addEventListener('submit', (e) => {
        e.preventDefault();
        const input = document.getElementById('library-folder-name');
        const name = input.value.trim();
        if (!name) return;
        store.createFolder(name);
        input.value = '';
        refresh();
        showNotification(`Folder created: ${name}`);
    });

    playlistForm?.addEventListener('submit', (e) => {
        e.preventDefault();
        const input = document.getElementById('library-playlist-name');
        const folderSelect = document.getElementById('library-playlist-folder');
        const name = input.value.trim();
        if (!name) return;
        const playlist = store.createPlaylist(name, folderSelect?.value || null);
        input.value = '';
        refresh();
        showNotification(`Playlist created: ${playlist.name}`);
    });

    exportAllBtn?.addEventListener('click', () => {
        downloadTextFile(playlistsToCsv(store.allPlaylists()), 'yuke-library.csv');
        showNotification('Library CSV exported');
    });

    importInput?.addEventListener('change', async () => {
        const file = importInput.files?.[0];
        if (!file) return;
        try {
            const text = await file.text();
            const tracks = csvToTracks(text);
            if (!tracks.length) {
                showNotification('No tracks found in that CSV');
                return;
            }
            const baseName = file.name.replace(/\.csv$/i, '').trim() || 'Imported';
            const playlist = store.createPlaylist(baseName);
            for (const track of tracks) store.addTrackToPlaylist(playlist.id, track);
            showNotification(`Imported ${tracks.length} tracks into "${playlist.name}"`);
            refresh();
        } catch (error) {
            showNotification(`Import failed: ${error.message}`);
        }
        importInput.value = '';
    });

    content?.addEventListener('click', (e) => {
        const exportBtn = e.target.closest('[data-export-playlist]');
        const deleteBtn = e.target.closest('[data-delete-playlist]');
        const deleteFolderBtn = e.target.closest('[data-delete-folder]');
        if (exportBtn) {
            const playlist = store.getPlaylist(exportBtn.dataset.exportPlaylist);
            if (playlist) {
                downloadTextFile(tracksToCsv(playlist.tracks), `${playlist.name}.csv`);
                showNotification(`Exported "${playlist.name}"`);
            }
            return;
        }
        if (deleteBtn) {
            const playlist = store.getPlaylist(deleteBtn.dataset.deletePlaylist);
            store.deletePlaylist(deleteBtn.dataset.deletePlaylist);
            refresh();
            if (playlist) showNotification(`Deleted playlist "${playlist.name}"`);
            return;
        }
        if (deleteFolderBtn) {
            store.deleteFolder(deleteFolderBtn.dataset.deleteFolder);
            refresh();
            showNotification('Folder deleted (playlists kept)');
        }
    });

    const openPicker = (track) => {
        if (!pickerModal || !track) return;
        if (pickerTrack) {
            pickerTrack.textContent = `${getTrackTitle(track)} — ${getTrackArtists(track)}`;
        }
        const playlists = store.allPlaylists();
        if (!playlists.length) {
            pickerList.innerHTML = '<div class="placeholder-text">No playlists yet. Create one in the Library.</div>';
        } else {
            pickerList.innerHTML = playlists.map(playlist => {
                const folder = playlist.folderId ? store.getFolder(playlist.folderId) : null;
                return `<button class="library-picker-item" data-playlist-id="${playlist.id}">
                    <span class="library-picker-name">${folder ? `${folder.name} / ` : ''}${playlist.name}</span>
                    <span>${playlist.tracks.length} tracks</span>
                </button>`;
            }).join('');
            pickerList.querySelectorAll('[data-playlist-id]').forEach(btn => {
                btn.addEventListener('click', () => {
                    const playlist = store.getPlaylist(btn.dataset.playlistId);
                    const added = store.addTrackToPlaylist(playlist.id, snapshotTrack(track));
                    pickerModal.hidden = true;
                    showNotification(added
                        ? `Added to "${playlist.name}"`
                        : `Already in "${playlist.name}"`);
                    if (document.getElementById('page-library')?.classList.contains('active')) refresh();
                });
            });
        }
        pickerModal.hidden = false;
    };

    window.addEventListener('yuke:add-to-library', (e) => openPicker(e.detail?.track));
    pickerClose?.addEventListener('click', () => { if (pickerModal) pickerModal.hidden = true; });
    pickerModal?.addEventListener('click', (e) => {
        if (e.target === pickerModal) pickerModal.hidden = true;
    });

    return { store, refresh };
}
