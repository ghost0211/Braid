package com.braid.android.data.network

sealed class GatewayException(
    message: String,
    cause: Throwable? = null,
) : Exception(message, cause)

open class GatewayApiException(
    val httpStatus: Int,
    val errorCode: String,
    val apiMessage: String,
) : GatewayException(
    if (apiMessage.isNotBlank()) "$apiMessage ($errorCode, HTTP $httpStatus)" else "HTTP $httpStatus ($errorCode)",
)

class UnauthorizedException(
    apiMessage: String = "Invalid or revoked access token",
    errorCode: String = "unauthorized",
) : GatewayApiException(
    httpStatus = 401,
    errorCode = errorCode,
    apiMessage = apiMessage,
)

class GatewayNetworkException(
    message: String,
    cause: Throwable? = null,
) : GatewayException(message, cause)
