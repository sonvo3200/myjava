package org.microemu.cldc.datagram;

import java.io.IOException;
import java.net.DatagramSocket;
import java.net.InetAddress;
import javax.microedition.io.Datagram;
import javax.microedition.io.DatagramConnection;
import javax.microedition.io.UDPDatagramConnection;
import org.microemu.microedition.io.ConnectionImplementation;

public class Connection implements DatagramConnection, UDPDatagramConnection, ConnectionImplementation {

    public static final String PROTOCOL = "datagram://";
    private DatagramSocket socket;
    private String address;

    public void close() throws IOException {
        if (socket != null) {
            socket.close();
        }
    }

    public int getMaximumLength() throws IOException {
        return Math.min(socket.getReceiveBufferSize(), socket.getSendBufferSize());
    }

    public int getNominalLength() throws IOException {
        return getMaximumLength();
    }

    public void send(Datagram dgram) throws IOException {
        socket.send(((DatagramImpl) dgram).getDatagramPacket());
    }

    public void receive(Datagram dgram) throws IOException {
        socket.receive(((DatagramImpl) dgram).getDatagramPacket());
    }

    public Datagram newDatagram(int size) throws IOException {
        return newDatagram(size, address);
    }

    public Datagram newDatagram(int size, String addr) throws IOException {
        Datagram datagram = new DatagramImpl(size);
        datagram.setAddress(addr);
        return datagram;
    }

    public Datagram newDatagram(byte[] buf, int size) throws IOException {
        return newDatagram(buf, size, address);
    }

    public Datagram newDatagram(byte[] buf, int size, String addr) throws IOException {
        Datagram datagram = new DatagramImpl(buf, size);
        datagram.setAddress(addr);
        return datagram;
    }

    public String getLocalAddress() throws IOException {
        InetAddress addr = socket.getInetAddress();
        if (addr == null) {
            addr = InetAddress.getLocalHost();
        } else {
            addr = socket.getLocalAddress();
        }
        return addr.getHostAddress();
    }

    public int getLocalPort() throws IOException {
        return socket.getLocalPort();
    }

    public javax.microedition.io.Connection openConnection(String name, int mode, boolean timeouts) throws IOException {
        if (!org.microemu.cldc.http.Connection.isAllowNetworkConnection()) {
            throw new IOException("No network");
        }
        if (!name.startsWith(PROTOCOL)) {
            throw new IOException("Invalid Protocol " + name);
        }
        String clean = name;
        int semi = clean.indexOf(';');
        if (semi != -1) {
            clean = clean.substring(0, semi);
        }
        address = clean.substring(PROTOCOL.length()).trim();
        int index = address.indexOf(':');
        if (index == -1) {
            throw new IOException("Port missing in datagram URL: " + name);
        }
        int port = Integer.parseInt(address.substring(index + 1).trim());
        if (index == 0) {
            socket = new DatagramSocket(port);
        } else {
            String host = address.substring(0, index).trim();
            socket = new DatagramSocket();
            socket.connect(InetAddress.getByName(host), port);
        }
        if (timeouts) {
            socket.setSoTimeout(15000);
        }
        return this;
    }
}
