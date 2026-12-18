<?php

namespace App\Services\WebAuthn;

use RuntimeException;

/**
 * Minimal CBOR decoder (RFC 8949) sufficient for WebAuthn attestation objects,
 * authenticator data credential keys and COSE public keys.
 */
class CborDecoder
{
    private int $pos = 0;

    private int $length;

    public function __construct(private readonly string $data)
    {
        $this->length = strlen($data);
    }

    public static function decode(string $data): mixed
    {
        $decoder = new self($data);

        return $decoder->read();
    }

    private function read(): mixed
    {
        if ($this->pos >= $this->length) {
            throw new RuntimeException('Unexpected end of CBOR data.');
        }
        $initial = ord($this->data[$this->pos++]);
        $major = $initial >> 5;
        $additional = $initial & 0x1f;

        return match ($major) {
            0 => $this->readUint($additional),
            1 => -1 - $this->readUint($additional),
            2 => $this->readBytes($additional),
            3 => $this->readBytes($additional),
            4 => $this->readArray($additional),
            5 => $this->readMap($additional),
            6 => $this->readTag($additional),
            7 => $this->readSimple($additional),
            default => throw new RuntimeException('Unsupported CBOR major type.'),
        };
    }

    private function readUint(int $additional): int
    {
        if ($additional < 24) {
            return $additional;
        }
        if ($additional === 24) {
            $this->requireBytes(1);
            $value = ord($this->data[$this->pos]);
            $this->pos += 1;

            return $value;
        }
        if ($additional === 25) {
            $this->requireBytes(2);
            $value = unpack('n', substr($this->data, $this->pos, 2));
            $this->pos += 2;

            return (int) ($value[1] ?? 0);
        }
        if ($additional === 26) {
            $this->requireBytes(4);
            $value = unpack('N', substr($this->data, $this->pos, 4));
            $this->pos += 4;

            return (int) ($value[1] ?? 0);
        }
        if ($additional === 27) {
            $this->requireBytes(8);
            $value = unpack('J', substr($this->data, $this->pos, 8));
            $this->pos += 8;

            return (int) ($value[1] ?? 0);
        }

        throw new RuntimeException('Indefinite or unsupported CBOR additional information.');
    }

    private function readBytes(int $additional): string
    {
        if ($additional === 31) {
            $out = '';
            while (true) {
                if ($this->pos >= $this->length) {
                    throw new RuntimeException('Unterminated indefinite CBOR string.');
                }
                if (ord($this->data[$this->pos]) === 0xff) {
                    $this->pos++;
                    break;
                }
                $chunk = $this->read();
                if (! is_string($chunk)) {
                    throw new RuntimeException('Invalid CBOR string chunk.');
                }
                $out .= $chunk;
            }

            return $out;
        }
        $len = $this->readUint($additional);
        if ($len < 0 || $this->pos + $len > $this->length) {
            throw new RuntimeException('CBOR byte string exceeds input length.');
        }
        $value = substr($this->data, $this->pos, $len);
        $this->pos += $len;

        return $value;
    }

    /** @return array<int, mixed> */
    private function readArray(int $additional): array
    {
        $items = [];
        if ($additional === 31) {
            while (true) {
                if ($this->pos >= $this->length) {
                    throw new RuntimeException('Unterminated indefinite CBOR array.');
                }
                if (ord($this->data[$this->pos]) === 0xff) {
                    $this->pos++;
                    break;
                }
                $items[] = $this->read();
            }

            return $items;
        }
        $len = $this->readUint($additional);
        for ($i = 0; $i < $len; $i++) {
            $items[] = $this->read();
        }

        return $items;
    }

    /** @return array<int|string, mixed> */
    private function readMap(int $additional): array
    {
        $map = [];
        if ($additional === 31) {
            while (true) {
                if ($this->pos >= $this->length) {
                    throw new RuntimeException('Unterminated indefinite CBOR map.');
                }
                if (ord($this->data[$this->pos]) === 0xff) {
                    $this->pos++;
                    break;
                }
                $key = $this->read();
                if (! is_int($key) && ! is_string($key)) {
                    throw new RuntimeException('Unsupported CBOR map key type.');
                }
                $map[$key] = $this->read();
            }

            return $map;
        }
        $len = $this->readUint($additional);
        for ($i = 0; $i < $len; $i++) {
            $key = $this->read();
            if (! is_int($key) && ! is_string($key)) {
                throw new RuntimeException('Unsupported CBOR map key type.');
            }
            $map[$key] = $this->read();
        }

        return $map;
    }

    private function readTag(int $additional): mixed
    {
        $this->readUint($additional);

        return $this->read();
    }

    private function readSimple(int $additional): mixed
    {
        return match ($additional) {
            20 => false,
            21 => true,
            22, 23 => null,
            24 => $this->skip(1),
            25 => $this->skip(2),
            26 => $this->skip(4),
            27 => $this->skip(8),
            default => throw new RuntimeException('Unsupported CBOR simple value.'),
        };
    }

    private function skip(int $bytes): null
    {
        $this->requireBytes($bytes);
        $this->pos += $bytes;

        return null;
    }

    private function requireBytes(int $bytes): void
    {
        if ($this->pos + $bytes > $this->length) {
            throw new RuntimeException('Unexpected end of CBOR data.');
        }
    }
}
