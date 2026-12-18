package org.microemu.cldc.socket;

import java.io.IOException;
import org.microemu.cldc.ClosedConnection;

public class Connection implements ClosedConnection {

    public javax.microedition.io.Connection open(String name) throws IOException {
        if (!org.microemu.cldc.http.Connection.isAllowNetworkConnection()) {
            throw new IOException("No network");
        }
        String cleanName = name;
        int semi = cleanName.indexOf(';');
        if (semi != -1) {
            cleanName = cleanName.substring(0, semi);
        }
        int portSepIndex = cleanName.lastIndexOf(':');
        if (portSepIndex == -1) {
            throw new IOException("Port missing in socket URL: " + name);
        }
        int port = Integer.parseInt(cleanName.substring(portSepIndex + 1).trim());
        String host = cleanName.substring("socket://".length(), portSepIndex).trim();
        if (host.length() > 0) {
            SocketConnection conn = new SocketConnection(host, port);
            try {
                conn.setSocketOption(javax.microedition.io.SocketConnection.DELAY, 1);
                conn.setSocketOption(javax.microedition.io.SocketConnection.KEEPALIVE, 1);
            } catch (Throwable ignored) {
            }
            return conn;
        } else {
            return new ServerSocketConnection(port);
        }
    }

    public void close() throws IOException {
        // Implemented in SocketConnection or ServerSocketConnection
    }
}
