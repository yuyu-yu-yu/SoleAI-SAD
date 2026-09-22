package com.xieluyao.shoppingassistant.shopping_assistant_mobile

import android.Manifest
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel
import java.util.Locale

class MainActivity : FlutterActivity() {
    private val voiceChannelName = "shopping_assistant/voice"
    private val recordAudioRequestCode = 7301
    private val speechActivityRequestCode = 7302
    private var permissionResult: MethodChannel.Result? = null
    private var permissionMode: String? = null
    private var activeResult: MethodChannel.Result? = null
    private var speechRecognizer: SpeechRecognizer? = null

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, voiceChannelName)
            .setMethodCallHandler { call, result ->
                when (call.method) {
                    "ensurePermission" -> ensureVoicePermission(result)
                    "listen" -> startVoiceInput(result)
                    else -> result.notImplemented()
                }
            }
    }

    private fun ensureVoicePermission(result: MethodChannel.Result) {
        if (hasRecordAudioPermission()) {
            result.success(true)
            return
        }
        if (permissionResult != null || activeResult != null) {
            result.error("busy", "正在处理语音权限，请稍等。", null)
            return
        }
        permissionResult = result
        permissionMode = "permission"
        requestRecordAudioPermission()
    }

    private fun startVoiceInput(result: MethodChannel.Result) {
        if (activeResult != null || permissionResult != null) {
            result.error("busy", "正在听写中，请稍等。", null)
            return
        }

        if (!hasRecordAudioPermission()) {
            permissionResult = result
            permissionMode = "listen"
            requestRecordAudioPermission()
            return
        }

        if (SpeechRecognizer.isRecognitionAvailable(this)) {
            launchRecognizer(result)
        } else {
            launchSpeechActivity(result)
        }
    }

    private fun hasRecordAudioPermission(): Boolean {
        return Build.VERSION.SDK_INT < Build.VERSION_CODES.M ||
            checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
    }

    private fun requestRecordAudioPermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), recordAudioRequestCode)
        }
    }

    private fun launchRecognizer(result: MethodChannel.Result) {
        activeResult = result
        speechRecognizer?.destroy()
        speechRecognizer = SpeechRecognizer.createSpeechRecognizer(this).also { recognizer ->
            recognizer.setRecognitionListener(object : RecognitionListener {
                override fun onReadyForSpeech(params: Bundle?) = Unit
                override fun onBeginningOfSpeech() = Unit
                override fun onRmsChanged(rmsdB: Float) = Unit
                override fun onBufferReceived(buffer: ByteArray?) = Unit
                override fun onEndOfSpeech() = Unit
                override fun onPartialResults(partialResults: Bundle?) = Unit
                override fun onEvent(eventType: Int, params: Bundle?) = Unit

                override fun onError(error: Int) {
                    if (error == SpeechRecognizer.ERROR_CLIENT ||
                        error == SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS
                    ) {
                        fallbackToSpeechActivity()
                    } else {
                        finishWithError("recognition_error", readableSpeechError(error))
                    }
                }

                override fun onResults(results: Bundle?) {
                    val matches = results
                        ?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                        .orEmpty()
                    finishWithText(matches.firstOrNull().orEmpty())
                }
            })

            val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
                putExtra(
                    RecognizerIntent.EXTRA_LANGUAGE_MODEL,
                    RecognizerIntent.LANGUAGE_MODEL_FREE_FORM
                )
                putExtra(RecognizerIntent.EXTRA_LANGUAGE, Locale.getDefault().toLanguageTag())
                putExtra(RecognizerIntent.EXTRA_LANGUAGE_PREFERENCE, Locale.SIMPLIFIED_CHINESE.toLanguageTag())
                putExtra(RecognizerIntent.EXTRA_PROMPT, "说出你的鞋款要求")
                putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
                putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, false)
            }
            recognizer.startListening(intent)
        }
    }

    private fun fallbackToSpeechActivity() {
        val result = activeResult ?: return
        activeResult = null
        speechRecognizer?.destroy()
        speechRecognizer = null
        launchSpeechActivity(result)
    }

    private fun launchSpeechActivity(result: MethodChannel.Result) {
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(
                RecognizerIntent.EXTRA_LANGUAGE_MODEL,
                RecognizerIntent.LANGUAGE_MODEL_FREE_FORM
            )
            putExtra(RecognizerIntent.EXTRA_LANGUAGE, Locale.getDefault().toLanguageTag())
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_PREFERENCE, Locale.SIMPLIFIED_CHINESE.toLanguageTag())
            putExtra(RecognizerIntent.EXTRA_PROMPT, "说出你的鞋款要求")
            putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
        }

        val canHandle = intent.resolveActivity(packageManager) != null
        if (!canHandle) {
            result.error("unavailable", "这台手机没有可用的系统语音识别入口。", null)
            return
        }

        activeResult = result
        try {
            startActivityForResult(intent, speechActivityRequestCode)
        } catch (error: ActivityNotFoundException) {
            activeResult = null
            result.error("unavailable", "这台手机没有可用的系统语音识别入口。", null)
        }
    }

    private fun finishWithText(text: String) {
        activeResult?.success(text)
        activeResult = null
        speechRecognizer?.destroy()
        speechRecognizer = null
    }

    private fun finishWithError(code: String, message: String) {
        activeResult?.error(code, message, null)
        activeResult = null
        speechRecognizer?.destroy()
        speechRecognizer = null
    }

    private fun readableSpeechError(error: Int): String {
        return when (error) {
            SpeechRecognizer.ERROR_AUDIO -> "录音暂时不可用，请稍后再试。"
            SpeechRecognizer.ERROR_CLIENT -> "语音服务暂时不可用，可以先手动输入。"
            SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "需要麦克风权限才能语音输入。"
            SpeechRecognizer.ERROR_NETWORK,
            SpeechRecognizer.ERROR_NETWORK_TIMEOUT -> "语音识别需要网络，请检查连接。"
            SpeechRecognizer.ERROR_NO_MATCH -> "没有听清楚，可以再说一次。"
            SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> "语音识别正在忙，请稍后再试。"
            SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> "没有听到声音，可以再试一次。"
            else -> "暂时无法使用语音输入。"
        }
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != recordAudioRequestCode) return

        val result = permissionResult ?: return
        val mode = permissionMode
        permissionResult = null
        permissionMode = null
        if (grantResults.firstOrNull() == PackageManager.PERMISSION_GRANTED) {
            if (mode == "listen") {
                if (SpeechRecognizer.isRecognitionAvailable(this)) {
                    launchRecognizer(result)
                } else {
                    launchSpeechActivity(result)
                }
            } else {
                result.success(true)
            }
        } else {
            result.error("permission_denied", "需要麦克风权限才能语音输入。", null)
        }
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != speechActivityRequestCode) return

        val result = activeResult ?: return
        activeResult = null
        if (resultCode == Activity.RESULT_OK) {
            val matches = data
                ?.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)
                .orEmpty()
            result.success(matches.firstOrNull().orEmpty())
        } else {
            result.error("cancelled", "已取消语音输入。", null)
        }
    }

    override fun onDestroy() {
        speechRecognizer?.destroy()
        speechRecognizer = null
        super.onDestroy()
    }
}
