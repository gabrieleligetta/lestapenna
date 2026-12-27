import { copyAndVerifyObject } from '../../../src/services/objectStoreTransfer';
import { FakeObjectStore } from '../../helpers/fakeObjectStore';

it('copies and verifies bytes across providers while retaining the source', async () => {
    const source = new FakeObjectStore('source');
    const destination = new FakeObjectStore('destination');
    source.objects.set('old/key', Buffer.from('recording'));
    await copyAndVerifyObject(source, destination, 'old/key', 'new/key');
    expect(destination.objects.get('new/key')).toEqual(source.objects.get('old/key'));
    expect(source.objects.has('old/key')).toBe(true);
});

it('rejects same-size corruption without deleting the source', async () => {
    const source = new FakeObjectStore('source');
    const destination = new FakeObjectStore('destination');
    source.objects.set('audio', Buffer.from('original'));
    destination.corruptWrites = true;
    await expect(copyAndVerifyObject(source, destination, 'audio')).rejects.toThrow('checksum mismatch');
    expect(source.objects.get('audio')?.toString()).toBe('original');
});

it('fails promptly when a destination rejects the upload stream', async () => {
    const source = new FakeObjectStore('source');
    const destination = new FakeObjectStore('destination');
    source.objects.set('audio', Buffer.alloc(256 * 1024));
    destination.putStream = async () => { throw new Error('credential revoked'); };
    await expect(copyAndVerifyObject(source, destination, 'audio')).rejects.toThrow('credential revoked');
    expect(source.objects.has('audio')).toBe(true);
});
