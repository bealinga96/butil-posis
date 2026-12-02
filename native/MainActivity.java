package com.saltandpepperr.butil;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(BtPrinterPlugin.class);   // must come BEFORE super.onCreate
        super.onCreate(savedInstanceState);
    }
}
