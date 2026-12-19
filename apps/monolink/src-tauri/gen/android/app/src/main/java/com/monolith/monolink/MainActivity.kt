package com.monolith.monolink

import android.os.Bundle
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  private external fun nativeStudioLinkForeground(foreground: Boolean)

  override fun onStart() {
    super.onStart()
    notifyStudioLinkForeground(true)
  }

  override fun onStop() {
    try {
      notifyStudioLinkForeground(false)
    } finally {
      super.onStop()
    }
  }

  private fun notifyStudioLinkForeground(foreground: Boolean) {
    try {
      nativeStudioLinkForeground(foreground)
    } catch (_: UnsatisfiedLinkError) {
      // No foreground signal means native Studio Link stays unavailable.
    }
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
  }
}
