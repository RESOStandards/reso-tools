import { describe, expect, it } from 'vitest';
import { onServiceOrigin } from '../src/sources/walks.js';

describe('onServiceOrigin', () => {
  it('keeps a next link on the service origin as it is', () => {
    expect(onServiceOrigin('http://a.test/odata/Property?$skip=2', 'http://a.test/odata')).toBe('http://a.test/odata/Property?$skip=2');
  });

  it('moves a next link that names an internal host to the service origin', () => {
    expect(onServiceOrigin('http://internal:8080/odata/Property?$skip=2', 'https://a.test/odata')).toBe(
      'https://a.test/odata/Property?$skip=2'
    );
  });

  it('resolves a relative next link against the service root', () => {
    expect(onServiceOrigin('/odata/Property?$skip=2', 'http://a.test/odata')).toBe('http://a.test/odata/Property?$skip=2');
  });

  it('stops on a next link that resolves to the service root', () => {
    // `//Property?...` is protocol-relative: Property becomes the host, and the path is the root.
    expect(() => onServiceOrigin('//Property?$skip=2', 'http://127.0.0.1:8080')).toThrow(/does not address a resource/);
  });
});
