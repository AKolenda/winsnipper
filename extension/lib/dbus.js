import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {asyncCall, checkActive, closeStream} from './io.js';
import {warn} from './log.js';

const SHELL_NAME = 'io.github.winsnipper.Shell';
const SHELL_PATH = '/io/github/winsnipper/Shell';
const EDITOR_NAME = 'io.github.winsnipper.Editor';
const EDITOR_PATH = '/io/github/winsnipper/Editor';
const MAX_IMAGE_BYTES = 256 * 1024 * 1024;
const MAX_SINGLE_READ_BYTES = 8 * 1024 * 1024;
const CHUNK_BYTES = 1024 * 1024;
const PNG_SIGNATURE = new GLib.Bytes(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]));
const INTERFACE = `<node><interface name="io.github.winsnipper.Shell">
    <method name="SetClipboardImage"><arg type="s" name="path" direction="in"/></method>
    <method name="Snip"/>
</interface></node>`;

async function readClipboardImage(path, cancellable, active) {
    if (!GLib.path_is_absolute(path) || !path.endsWith('.png'))
        throw new Error('Expected an absolute .png path');
    const file = Gio.File.new_for_path(path);
    const info = await asyncCall(file, 'query_info_async', 'query_info_finish',
        ['standard::type,standard::size', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
            GLib.PRIORITY_DEFAULT, cancellable]);
    checkActive(active);
    if (info.get_file_type() !== Gio.FileType.REGULAR || info.get_size() >= MAX_IMAGE_BYTES)
        throw new Error('PNG must be a regular file smaller than 256 MiB');
    const stream = await asyncCall(file, 'read_async', 'read_finish',
        [GLib.PRIORITY_DEFAULT, cancellable]);
    try {
        checkActive(active);
        const openedInfo = await asyncCall(stream, 'query_info_async', 'query_info_finish',
            ['standard::type,standard::size', GLib.PRIORITY_DEFAULT, cancellable]);
        checkActive(active);
        const size = openedInfo.get_size();
        if (openedInfo.get_file_type() !== Gio.FileType.REGULAR || size >= MAX_IMAGE_BYTES)
            throw new Error('The opened PNG is not an acceptable regular file');

        // Size is only a hint. Defer copying a small file until we know it has more data.
        const signatureLength = PNG_SIGNATURE.get_size();
        const trySingleRead = size <= MAX_SINGLE_READ_BYTES;
        const firstCount = trySingleRead ? Math.max(size, signatureLength) : CHUNK_BYTES;
        let first = null;
        const output = Gio.MemoryOutputStream.new_resizable();
        let total = 0;
        try {
            for (;;) {
                const isFirst = total === 0;
                const bytes = await asyncCall(stream, 'read_bytes_async', 'read_bytes_finish',
                    [isFirst ? firstCount : CHUNK_BYTES, GLib.PRIORITY_DEFAULT, cancellable]);
                checkActive(active);
                if (!bytes.get_size())
                    break;
                total += bytes.get_size();
                if (total >= MAX_IMAGE_BYTES)
                    throw new Error('PNG grew beyond the 256 MiB limit');
                if (isFirst) {
                    if (total < signatureLength ||
                        !bytes.new_from_bytes(0, signatureLength).equal(PNG_SIGNATURE))
                        throw new Error('File does not have a PNG signature');
                    if (trySingleRead) {
                        first = bytes;
                        continue;
                    }
                }
                // A short read or growth needs the buffered prefix too.
                if (first) {
                    output.write_bytes(first, null);
                    first = null;
                }
                output.write_bytes(bytes, null);
            }
            if (!total)
                throw new Error('PNG is empty');
            if (first)
                return first;
            output.close(null);
            return output.steal_as_bytes();
        } finally {
            if (!output.is_closed())
                output.close(null);
        }
    } finally {
        await closeStream(stream);
    }
}

export class ShellService {
    constructor(startSnip, imageSaved, cancellable, active) {
        this._active = active;
        this._cancellable = cancellable;
        this._startSnip = startSnip;
        this._imageSaved = imageSaved;
        // Bumped by every clipboard write; an older request that finishes
        // reading later must not overwrite newer content.
        this._clipboardGeneration = 0;
        this._object = Gio.DBusExportedObject.wrapJSObject(INTERFACE, this);
        try {
            this._object.export(Gio.DBus.session, SHELL_PATH);
            this._owner = Gio.bus_own_name_on_connection(Gio.DBus.session, SHELL_NAME,
                Gio.BusNameOwnerFlags.NONE, null,
                () => {
                    if (active())
                        warn('Shell D-Bus name is unavailable');
                });
        } catch (error) {
            this._object.unexport();
            throw error;
        }
    }

    SnipAsync(_params, invocation) {
        try {
            checkActive(this._active);
            this._startSnip();
            invocation.return_value(null);
        } catch (error) {
            invocation.return_dbus_error(`${SHELL_NAME}.Error`, error.message);
        }
    }

    async SetClipboardImageAsync([path], invocation) {
        const generation = ++this._clipboardGeneration;
        try {
            checkActive(this._active);
            const bytes = await readClipboardImage(path, this._cancellable, this._active);
            checkActive(this._active);
            // The editor calls this after every save, so it also marks an edit.
            this._imageSaved(path);
            if (generation !== this._clipboardGeneration) {
                // Only for a newer write. On teardown the editor gets Error and
                // falls back to its own clipboard, so the copy is not lost.
                invocation.return_dbus_error(`${SHELL_NAME}.Cancelled`, 'Superseded by a newer clipboard image');
                return;
            }
            this._setClipboard(bytes);
            invocation.return_value(null);
        } catch (error) {
            warn('SetClipboardImage failed', error);
            invocation.return_dbus_error(`${SHELL_NAME}.Error`, error.message);
        }
    }

    setClipboardBytes(bytes) {
        this._clipboardGeneration++;
        this._setClipboard(bytes);
    }

    _setClipboard(bytes) {
        St.Clipboard.get_default().set_content(St.ClipboardType.CLIPBOARD, 'image/png', bytes);
    }

    destroy() {
        if (this._owner) {
            Gio.bus_unown_name(this._owner);
            this._owner = 0;
        }
        this._object?.unexport();
        this._object = null;
        this._startSnip = null;
        this._imageSaved = null;
    }
}

export class EditorClient {
    constructor(cancellable, active) {
        this._cancellable = cancellable;
        this._active = active;
    }

    prewarm(path = '') {
        const action = path ? 'prewarm-path' : 'prewarm';
        const parameters = path ? [new GLib.Variant('s', path)] : [];
        this._call('ActivateAction', new GLib.Variant('(sava{sv})', [action, parameters, {}]),
            ['--gapplication-service']);
    }

    open(path) {
        this._call('Open', new GLib.Variant('(asa{sv})',
            [[Gio.File.new_for_path(path).get_uri()], {}]), [path]);
    }

    _call(method, parameters, fallbackArgs) {
        if (!this._active())
            return;
        const failed = error => {
            if (!this._active())
                return;
            // A slow D-Bus activation may still succeed; spawning would race it.
            if (error?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.TIMED_OUT) ||
                error?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED) ||
                error?.matches?.(Gio.DBusError, Gio.DBusError.TIMEOUT) ||
                error?.matches?.(Gio.DBusError, Gio.DBusError.TIMED_OUT) ||
                error?.matches?.(Gio.DBusError, Gio.DBusError.NO_REPLY)) {
                warn(`Editor ${method} did not reply in time`, error);
                return;
            }
            warn(`Editor ${method} failed; trying launcher`, error);
            try {
                // install.sh puts the launcher in ~/.local/bin; the .deb puts it in /usr/bin.
                const userLauncher = GLib.build_filenamev([GLib.get_home_dir(), '.local', 'bin', 'winsnipper-editor']);
                const launcher = GLib.file_test(userLauncher, GLib.FileTest.IS_EXECUTABLE)
                    ? userLauncher : GLib.find_program_in_path('winsnipper-editor') ?? userLauncher;
                GLib.spawn_async(null, [launcher, ...fallbackArgs], null,
                    GLib.SpawnFlags.DEFAULT, null);
            } catch (spawnError) {
                warn('Could not launch editor', spawnError);
            }
        };
        try {
            Gio.DBus.session.call(EDITOR_NAME, EDITOR_PATH, 'org.freedesktop.Application',
                method, parameters, null, Gio.DBusCallFlags.NONE, 5000, this._cancellable,
                (connection, result) => {
                    try {
                        connection.call_finish(result);
                    } catch (error) {
                        failed(error);
                    }
                });
        } catch (error) {
            failed(error);
        }
    }
}
