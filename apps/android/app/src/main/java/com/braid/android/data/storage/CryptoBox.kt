package com.braid.android.data.storage

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.security.KeyStore
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Encryption box used to protect sensitive credentials (such as the gateway access token)
 * before persisting them to local storage.
 */
interface CryptoBox {
    fun encrypt(plaintext: String): String
    fun decrypt(ciphertext: String): String
}

/**
 * Shared AES-256-GCM framing helper (`version(1) || ivLen(1) || iv || ciphertext+tag`).
 */
internal object AesGcmEnvelope {
    private const val TRANSFORMATION = "AES/GCM/NoPadding"
    private const val FORMAT_VERSION: Byte = 1
    private const val GCM_TAG_BITS = 128

    fun encryptWithKey(plaintext: String, key: SecretKey): String {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, key)
        val iv = cipher.iv
        val encrypted = cipher.doFinal(plaintext.toByteArray(Charsets.UTF_8))

        val payload = ByteArray(2 + iv.size + encrypted.size)
        payload[0] = FORMAT_VERSION
        payload[1] = iv.size.toByte()
        System.arraycopy(iv, 0, payload, 2, iv.size)
        System.arraycopy(encrypted, 0, payload, 2 + iv.size, encrypted.size)
        return Base64.getEncoder().encodeToString(payload)
    }

    fun decryptWithKey(ciphertext: String, key: SecretKey): String {
        val payload = Base64.getDecoder().decode(ciphertext)
        require(payload.size > 2 && payload[0] == FORMAT_VERSION) {
            "Unsupported encrypted token payload format"
        }
        val ivLen = payload[1].toInt() and 0xFF
        require(ivLen in 12..16 && payload.size > 2 + ivLen) {
            "Malformed encrypted token IV"
        }
        val iv = payload.copyOfRange(2, 2 + ivLen)
        val body = payload.copyOfRange(2 + ivLen, payload.size)

        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(GCM_TAG_BITS, iv))
        val plainBytes = cipher.doFinal(body)
        return String(plainBytes, Charsets.UTF_8)
    }
}

/**
 * Android Keystore-backed AES-256-GCM implementation.
 *
 * Key material never leaves the Android Keystore; each encryption generates a fresh 96-bit GCM IV.
 */
class AndroidKeystoreCryptoBox(
    private val keyAlias: String = DEFAULT_KEY_ALIAS,
) : CryptoBox {

    private fun getOrCreateKey(): SecretKey {
        val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
        val existing = keyStore.getKey(keyAlias, null) as? SecretKey
        if (existing != null) return existing

        val generator = KeyGenerator.getInstance(
            KeyProperties.KEY_ALGORITHM_AES,
            ANDROID_KEYSTORE,
        )
        val spec = KeyGenParameterSpec.Builder(
            keyAlias,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .setRandomizedEncryptionRequired(true)
            .build()
        generator.init(spec)
        return generator.generateKey()
    }

    override fun encrypt(plaintext: String): String =
        AesGcmEnvelope.encryptWithKey(plaintext, getOrCreateKey())

    override fun decrypt(ciphertext: String): String =
        AesGcmEnvelope.decryptWithKey(ciphertext, getOrCreateKey())

    companion object {
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val DEFAULT_KEY_ALIAS = "braid_gateway_access_token_aes_gcm_v1"
    }
}
