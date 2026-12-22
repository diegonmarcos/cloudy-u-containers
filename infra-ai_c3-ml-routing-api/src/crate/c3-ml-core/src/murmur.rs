//! MurmurHash3 x86_32 (Austin Appleby, public domain), the featurizer's bucket hash.
//! Specified so a second implementation (Cloud SI, Kotlin) is bit-identical: little-endian blocks,
//! seed 0 in the featurizer, the standard tail and finalizer.

pub fn murmur3_x86_32(data: &[u8], seed: u32) -> u32 {
    const C1: u32 = 0xcc9e_2d51;
    const C2: u32 = 0x1b87_3593;
    let mut h1 = seed;
    let nblocks = data.len() / 4;
    for i in 0..nblocks {
        let b = &data[i * 4..i * 4 + 4];
        let mut k1 = u32::from_le_bytes([b[0], b[1], b[2], b[3]]);
        k1 = k1.wrapping_mul(C1);
        k1 = k1.rotate_left(15);
        k1 = k1.wrapping_mul(C2);
        h1 ^= k1;
        h1 = h1.rotate_left(13);
        h1 = h1.wrapping_mul(5).wrapping_add(0xe654_6b64);
    }
    let tail = &data[nblocks * 4..];
    let mut k1: u32 = 0;
    if tail.len() >= 3 {
        k1 ^= (tail[2] as u32) << 16;
    }
    if tail.len() >= 2 {
        k1 ^= (tail[1] as u32) << 8;
    }
    if !tail.is_empty() {
        k1 ^= tail[0] as u32;
        k1 = k1.wrapping_mul(C1);
        k1 = k1.rotate_left(15);
        k1 = k1.wrapping_mul(C2);
        h1 ^= k1;
    }
    h1 ^= data.len() as u32;
    h1 ^= h1 >> 16;
    h1 = h1.wrapping_mul(0x85eb_ca6b);
    h1 ^= h1 >> 13;
    h1 = h1.wrapping_mul(0xc2b2_ae35);
    h1 ^= h1 >> 16;
    h1
}

#[cfg(test)]
mod tests {
    use super::murmur3_x86_32 as m;

    // Published reference vectors of MurmurHash3_x86_32.
    #[test]
    fn reference_vectors() {
        assert_eq!(m(b"", 0), 0);
        assert_eq!(m(b"", 1), 0x514E_28B7);
        assert_eq!(m(b"", 0xffff_ffff), 0x81F1_6F39);
        assert_eq!(m(&[0, 0, 0, 0], 0), 0x2362_F9DE);
        assert_eq!(m(b"a", 0), 0x3C25_69B2);
        assert_eq!(m(b"abc", 0), 0xB3DD_93FA);
        assert_eq!(m(b"abcd", 0), 0x43ED_676A);
        assert_eq!(m(b"hello", 0), 0x248B_FA47);
        assert_eq!(m(b"Hello, world!", 1234), 0xFAF6_CDB3);
        assert_eq!(m(b"The quick brown fox jumps over the lazy dog", 0), 0x2E4F_F723);
    }
}
