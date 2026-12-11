package com.braid.android.data.storage

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import javax.crypto.KeyGenerator

class CryptoBoxTest {

    @Test
    fun aesGcmEnvelope_roundTripsWithUniqueIvAndDetectsTampering() {
        val keyGen = KeyGenerator.getInstance("AES").apply { init(256) }
        val key = keyGen.generateKey()
        val token = "brd_live_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-abc"

        val enc1 = AesGcmEnvelope.encryptWithKey(token, key)
        val enc2 = AesGcmEnvelope.encryptWithKey(token, key)

        assertNotEquals("Randomized GCM IV must produce distinct ciphertexts", enc1, enc2)
        assertTrue("Ciphertext must never contain plaintext token", !enc1.contains(token))
        assertEquals(token, AesGcmEnvelope.decryptWithKey(enc1, key))
        assertEquals(token, AesGcmEnvelope.decryptWithKey(enc2, key))

        // Flip last character to simulate tampering -> AEAD tag check must fail
        val tampered = enc1.dropLast(2) + if (enc1.endsWith("AA")) "BB" else "AA"
        val failed = runCatching { AesGcmEnvelope.decryptWithKey(tampered, key) }.isFailure
        assertTrue("Tampered ciphertext must fail GCM authentication", failed)
    }
}
