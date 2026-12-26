package com.lvaladou.parkingauto;

import android.content.Intent;
import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(ParkingBgGeoPlugin.class);
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
    }

    // Tapping an alert notification brings this singleTask Activity back to
    // the foreground via this callback (its WebView keeps running, so a
    // fresh onCreate never happens) — without this override it would just
    // resume on whatever tab was showing before, e.g. Réglages.
    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if ("home".equals(intent.getStringExtra("openView")) && bridge != null && bridge.getWebView() != null) {
            bridge.getWebView().post(() -> bridge.getWebView().evaluateJavascript(
                "if (typeof switchToView === 'function') switchToView('home');", null));
        }
    }
}
